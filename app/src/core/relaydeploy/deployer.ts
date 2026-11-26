/**
 * Relay deployment (OPERATIONS.md §11, DECISIONS D35, D64, BUILD M2).
 *
 * The relay is a **passive executor**: it owns no state and is never "upgraded"
 * or "patched" — deploying and re-deploying are the same operation, always.
 * The path is derived, never stored: it is always `<login>/yichuan-relay`, where
 * `login` is the managing PAT's own user. Multiple accounts simply mean one
 * relay repo per account, all with the same name.
 * Every run force-replaces the whole tree, so stale files cannot survive.
 *
 * Deployment uses **permission-item PATs** (D43): `repo.create` to create the
 * repo, `relay.manage` to push the template tree, `relay.secret` to write the
 * single long-lived secret, `github.read` to inspect status. The YIC_KEY itself
 * is generated once and kept in the OS key chain (D14/D17); it is written to
 * GitHub with a libsodium sealed box and never logged.
 *
 * `deploy` never swallows errors: each failure is surfaced as an actionable
 * `YichuanError` (auth / not_configured / invalid_request / internal).
 */

import { YichuanError, isYichuanError } from '../errors'
import { generateRelayKey } from '../crypto/seal'
import { sealBox as sealSecretBox } from '../github/sodium'
import type {
  Clock,
  GithubApi,
  GithubClientFactory,
  Logger,
  PatManager,
  RelayDeployResult,
  RelayDeployer,
  RelayTemplate,
  RelayTemplateLoader,
  RepoFile,
  SecretStore
} from '../ports'
import { SECRET_KEYS } from '../types'
import type { PermissionItem, RelayDeployStage, RelaySummary } from '../types'

/** Relay state kept locally — **not** an address. The path is always derived. */
export interface RelayPin {
  branch: string
  visibility: 'public' | 'private'
}

export interface SavedRelayPin {
  branch: string
  visibility: 'public' | 'private'
  version: number
  schema: number
  commit: string
  deployedAt: number
}

export interface RelayDeployerOptions {
  /** Account that owns this relay; scopes the YIC_KEY secret (D66). */
  accountId: string
  templateLoader: RelayTemplateLoader
  githubFactory: GithubClientFactory
  patManager: PatManager
  secrets: SecretStore
  getApiBase: () => string
  getPin: () => RelayPin
  savePin: (pin: SavedRelayPin) => Promise<void>
  /** Current GitHub login name (used when the caller names no owner). */
  getRelayOwnerDefault: () => Promise<string>
  clock: Clock
  logger: Logger
}

export const RELAY_REPO_NAME = 'yichuan-relay'
export const RELAY_SECRET_NAME = 'YIC_KEY'
const VERSION_FILE_PATH = 'relay/version.mjs'

/** `<login>/yichuan-relay` — the only place a relay can live. */
export const relayRepoPath = (owner: string): string => `${owner}/${RELAY_REPO_NAME}`

function parseTemplateVersion(text: string): { version: number | null; schema: number | null } {
  const versionMatch = /RELAY_VERSION\s*=\s*(\d+)/u.exec(text)
  const schemaMatch = /MANIFEST_SCHEMA\s*=\s*(\d+)/u.exec(text)
  return {
    version: versionMatch?.[1] !== undefined ? Number.parseInt(versionMatch[1], 10) : null,
    schema: schemaMatch?.[1] !== undefined ? Number.parseInt(schemaMatch[1], 10) : null
  }
}

export function createRelayDeployer(options: RelayDeployerOptions): RelayDeployer {
  const { templateLoader, githubFactory, patManager, secrets, clock, logger, accountId } = options

  const clientFor = (pat: string): GithubApi => githubFactory({ token: pat, apiBase: options.getApiBase() })

  const requirePat = async (item: PermissionItem, what: string): Promise<string> => {
    const pat = await patManager.resolve(item)
    if (pat === null || pat.length === 0) {
      throw new YichuanError('not_configured', `缺少${what}所需的 GitHub 权限，请到 设置 → 账号 录入 PAT。`, {
        action: 'open_settings',
        detail: `permission item missing: ${item}`
      })
    }
    return pat
  }

  const toRepoFiles = (template: RelayTemplate): RepoFile[] =>
    template.files.map((file) => ({
      path: file.path,
      content: file.content,
      // Workflows are parsed by GitHub; only real scripts keep an exec bit.
      mode: file.executable === true && file.path.endsWith('.mjs') ? '100755' : '100644'
    }))

  const wrap = (err: unknown, what: string): YichuanError => {
    if (isYichuanError(err)) return err
    return new YichuanError('internal', `${what}失败。`, {
      detail: err instanceof Error ? err.message : String(err),
      cause: err
    })
  }

  const resolveRelayKey = async (): Promise<string> => {
    const existing = await secrets.get(SECRET_KEYS.relayKeyFor(accountId))
    if (existing !== null && existing.length > 0) return existing
    const key = generateRelayKey()
    await secrets.set(SECRET_KEYS.relayKeyFor(accountId), key)
    logger.info('relay', 'generated relay YIC_KEY')
    return key
  }

  const writeRelaySecret = async (client: GithubApi, owner: string, repo: string, relayKey: string): Promise<void> => {
    const publicKey = await client.getRepoSecretPublicKey(owner, repo)
    if (publicKey.key.length === 0 || publicKey.keyId.length === 0) {
      throw new YichuanError('internal', 'GitHub 未返回替身库公钥，无法写入 YIC_KEY。', {
        detail: 'actions/secrets/public-key response missing key'
      })
    }
    const sealed = sealSecretBox(publicKey.key, relayKey)
    await client.putRepoSecret(owner, repo, RELAY_SECRET_NAME, sealed)
    logger.info('relay', 'wrote YIC_KEY secret', { owner, repo })
  }

  const findRepoOrNull = async (client: GithubApi, owner: string, repo: string): Promise<Awaited<ReturnType<GithubApi['getRepo']>> | null> => {
    try {
      return await client.getRepo(owner, repo)
    } catch (err) {
      if (isYichuanError(err) && err.errorClass === 'target_not_found') return null
      throw err
    }
  }

  const inject = async (
    owner: string,
    repo: string,
    branch: string,
    visibility: 'public' | 'private',
    existingRepoUrl: string | null,
    onProgress?: (stage: RelayDeployStage, note?: string) => void
  ): Promise<{ result: RelayDeployResult; repoUrl: string }> => {
    onProgress?.('template', '读取并写入替身模板')
    const template = await templateLoader.load()
    const managePat = await requirePat('relay.manage', '注入替身模板')
    const manageClient = clientFor(managePat)
    const files = toRepoFiles(template)
    const commitMessage = `yichuan relay v${template.version}`
    let commitSha: string
    logger.info('relay', 'injecting relay template', { owner, repo, branch, files: files.length, version: template.version })
    try {
      // `replace` drops anything that is not part of the template: re-deploying
      // is an overwrite, never a merge (D64).
      const commit = await manageClient.upsertFiles(owner, repo, branch, files, commitMessage, { replace: true })
      commitSha = commit.commitSha
      logger.info('relay', 'injected relay template', { owner, repo, commit: commitSha })
    } catch (err) {
      throw wrap(err, '向替身仓库写入模板')
    }
    const secretPat = await requirePat('relay.secret', '写入替身密钥')
    onProgress?.('secret', '写入长寿命 YIC_KEY')
    try {
      logger.info('relay', 'writing YIC_KEY secret', { owner, repo })
      await writeRelaySecret(clientFor(secretPat), owner, repo, await resolveRelayKey())
    } catch (err) {
      throw wrap(err, '写入替身密钥')
    }
    const deployedAt = clock.now()
    let repoUrl = existingRepoUrl
    if (repoUrl === null) {
      const repoInfo = await findRepoOrNull(manageClient, owner, repo)
      repoUrl = repoInfo?.htmlUrl ?? `https://github.com/${owner}/${repo}`
    }
    await options.savePin({
      branch,
      visibility,
      version: template.version,
      schema: template.schema,
      commit: commitSha,
      deployedAt
    })
    logger.info('relay', 'deployed relay', {
      owner,
      repo,
      branch,
      version: template.version,
      schema: template.schema,
      commit: commitSha
    })
    return {
      result: { owner, repo, branch, commitSha, repoUrl, createdAt: deployedAt },
      repoUrl
    }
  }

  return {
    async deploy(onProgress?: (stage: RelayDeployStage, note?: string) => void): Promise<RelayDeployResult> {
      onProgress?.('prepare', '准备替身部署')
      const pin = options.getPin()
      const owner = (await options.getRelayOwnerDefault()).trim()
      if (owner.length === 0) {
        throw new YichuanError('not_configured', '尚未登录 GitHub 账号，无法部署替身。请到 设置 → 账号 录入 PAT。', {
          action: 'open_settings'
        })
      }
      const repo = RELAY_REPO_NAME
      const visibility = pin.visibility
      let branch = pin.branch.trim().length > 0 ? pin.branch : 'main'

      // One path, one operation: ensure the repo exists, then overwrite it.
      onProgress?.('repo', '检查或创建替身仓库')
      const createPat = await requirePat('repo.create', '创建替身仓库')
      const createClient = clientFor(createPat)
      let repoInfo = await findRepoOrNull(createClient, owner, repo)
      if (repoInfo === null) {
        try {
          repoInfo = await createClient.createRepo({
            name: repo,
            private: visibility === 'private',
            autoInit: false,
            description: 'Yichuan relay (managed by Yichuan)'
          })
          logger.info('relay', 'created relay repo', { owner, repo, visibility })
        } catch (err) {
          // Another machine may have created it first; reuse.
          if (isYichuanError(err) && err.errorClass === 'invalid_request') {
            repoInfo = await findRepoOrNull(createClient, owner, repo)
          }
          if (repoInfo === null) throw wrap(err, '创建替身仓库')
        }
      }
      if (repoInfo === null) {
        throw new YichuanError('internal', '无法创建或读取替身仓库。', { detail: relayRepoPath(owner) })
      }
      if (repoInfo.defaultBranch !== null && repoInfo.defaultBranch.trim().length > 0) {
        branch = repoInfo.defaultBranch.trim()
      }
      const { result } = await inject(owner, repo, branch, visibility, repoInfo.htmlUrl || null, onProgress)
      return result
    },

    async status(): Promise<RelaySummary> {
      const pin = options.getPin()
      const owner = (await options.getRelayOwnerDefault()).trim()
      const known = owner.length > 0
      const summary: RelaySummary = {
        // "configured" means the path is known AND the repo holds our template;
        // a bare login alone is not a deployment.
        configured: false,
        owner: known ? owner : null,
        repo: known ? RELAY_REPO_NAME : null,
        visibility: pin.visibility,
        version: null,
        schema: null,
        deployedAt: null,
        deployedCommit: null,
        lastSelfCheck: null,
        repoUrl: null
      }
      if (!known) return summary
      const readPat = await requirePat('github.read', '读取替身状态')
      const client = clientFor(readPat)
      let repoInfo: Awaited<ReturnType<GithubApi['getRepo']>>
      try {
        repoInfo = await client.getRepo(owner, RELAY_REPO_NAME)
      } catch (err) {
        if (isYichuanError(err) && err.errorClass === 'target_not_found') return summary
        throw err
      }
      summary.repoUrl = repoInfo.htmlUrl
      const branch = pin.branch.trim().length > 0 ? pin.branch : 'main'
      try {
        const refs = await client.listRefs(owner, RELAY_REPO_NAME)
        const branchRef = refs.find((ref) => ref.ref === `refs/heads/${branch}`)
        summary.deployedCommit = branchRef?.sha ?? null
        const versionFile = await client.getFile(owner, RELAY_REPO_NAME, VERSION_FILE_PATH, branch)
        if (versionFile !== null) {
          const parsed = parseTemplateVersion(versionFile.content.toString('utf8'))
          summary.version = parsed.version
          summary.schema = parsed.schema
          summary.configured = branchRef !== undefined
        }
      } catch (err) {
        // An existing but still empty repo answers 409 → `ref_not_found`.
        if (
          !isYichuanError(err) ||
          (err.errorClass !== 'target_not_found' && err.errorClass !== 'ref_not_found')
        ) {
          throw err
        }
      }
      return summary
    },

    relayKey: resolveRelayKey
  }
}
