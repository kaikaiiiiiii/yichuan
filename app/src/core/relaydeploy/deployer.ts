/**
 * Relay deployment: create repo → inject template → write KG_KEY → record pin
 * (RELAY.md §11, DECISIONS D35, BUILD M2).
 *
 * Deployment uses **permission-item PATs** (D43): `repo.create` to create the
 * repo, `relay.manage` to push the template tree, `relay.secret` to write the
 * single long-lived secret, `github.read` to inspect status. The KG_KEY itself
 * is generated once and kept in the OS key chain (D14/D17); it is written to
 * GitHub with a libsodium sealed box and never logged.
 *
 * `deploy`/`upgrade` never swallow errors: each failure is surfaced as an
 * actionable `BighubError` (auth / not_configured / invalid_request / internal).
 */

import { BighubError, isBighubError } from '../errors'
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
import type { PermissionItem, RelaySummary } from '../types'

export interface RelayPin {
  owner: string | null
  repo: string | null
  branch: string
  visibility: 'public' | 'private'
}

export interface SavedRelayPin {
  owner: string
  repo: string
  branch: string
  visibility: 'public' | 'private'
  version: number
  schema: number
  commit: string
  deployedAt: number
}

export interface RelayDeployerOptions {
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

export const DEFAULT_RELAY_REPO = 'bighub-relay'
export const RELAY_SECRET_NAME = 'KG_KEY'
const VERSION_FILE_PATH = 'relay/version.mjs'

function parseTemplateVersion(text: string): { version: number | null; schema: number | null } {
  const versionMatch = /RELAY_VERSION\s*=\s*(\d+)/u.exec(text)
  const schemaMatch = /MANIFEST_SCHEMA\s*=\s*(\d+)/u.exec(text)
  return {
    version: versionMatch?.[1] !== undefined ? Number.parseInt(versionMatch[1], 10) : null,
    schema: schemaMatch?.[1] !== undefined ? Number.parseInt(schemaMatch[1], 10) : null
  }
}

export function createRelayDeployer(options: RelayDeployerOptions): RelayDeployer {
  const { templateLoader, githubFactory, patManager, secrets, clock, logger } = options

  const clientFor = (pat: string): GithubApi => githubFactory({ token: pat, apiBase: options.getApiBase() })

  const requirePat = async (item: PermissionItem, what: string): Promise<string> => {
    const pat = await patManager.resolve(item)
    if (pat === null || pat.length === 0) {
      throw new BighubError('not_configured', `缺少${what}所需的 GitHub 权限，请到 设置 → 账号 录入 PAT。`, {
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

  const wrap = (err: unknown, what: string): BighubError => {
    if (isBighubError(err)) return err
    return new BighubError('internal', `${what}失败。`, {
      detail: err instanceof Error ? err.message : String(err),
      cause: err
    })
  }

  const resolveRelayKey = async (): Promise<string> => {
    const existing = await secrets.get(SECRET_KEYS.relayKey)
    if (existing !== null && existing.length > 0) return existing
    const key = generateRelayKey()
    await secrets.set(SECRET_KEYS.relayKey, key)
    logger.info('relay', 'generated relay KG_KEY')
    return key
  }

  const writeRelaySecret = async (client: GithubApi, owner: string, repo: string, relayKey: string): Promise<void> => {
    const publicKey = await client.getRepoSecretPublicKey(owner, repo)
    if (publicKey.key.length === 0 || publicKey.keyId.length === 0) {
      throw new BighubError('internal', 'GitHub 未返回替身库公钥，无法写入 KG_KEY。', {
        detail: 'actions/secrets/public-key response missing key'
      })
    }
    const sealed = sealSecretBox(publicKey.key, relayKey)
    await client.putRepoSecret(owner, repo, RELAY_SECRET_NAME, sealed)
    logger.info('relay', 'wrote KG_KEY secret', { owner, repo })
  }

  const findRepoOrNull = async (client: GithubApi, owner: string, repo: string): Promise<Awaited<ReturnType<GithubApi['getRepo']>> | null> => {
    try {
      return await client.getRepo(owner, repo)
    } catch (err) {
      if (isBighubError(err) && err.errorClass === 'target_not_found') return null
      throw err
    }
  }

  const inject = async (
    owner: string,
    repo: string,
    branch: string,
    visibility: 'public' | 'private',
    existingRepoUrl: string | null
  ): Promise<{ result: RelayDeployResult; repoUrl: string }> => {
    const template = await templateLoader.load()
    const managePat = await requirePat('relay.manage', '注入替身模板')
    const manageClient = clientFor(managePat)
    const files = toRepoFiles(template)
    const commitMessage = `bighub relay v${template.version}`
    let commitSha: string
    logger.info('relay', 'injecting relay template', { owner, repo, branch, files: files.length, version: template.version })
    try {
      const commit = await manageClient.upsertFiles(owner, repo, branch, files, commitMessage)
      commitSha = commit.commitSha
      logger.info('relay', 'injected relay template', { owner, repo, commit: commitSha })
    } catch (err) {
      throw wrap(err, '向替身仓库写入模板')
    }
    const secretPat = await requirePat('relay.secret', '写入替身密钥')
    try {
      logger.info('relay', 'writing KG_KEY secret', { owner, repo })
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
      owner,
      repo,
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
    async deploy(input?: { owner?: string; repo?: string; visibility?: 'public' | 'private' }): Promise<RelayDeployResult> {
      const pin = options.getPin()
      const requestedOwner = input?.owner?.trim()
      const owner = requestedOwner && requestedOwner.length > 0 ? requestedOwner : (await options.getRelayOwnerDefault()).trim()
      if (owner.length === 0) {
        throw new BighubError('not_configured', '尚未登录 GitHub 账号，无法部署替身。请到 设置 → 账号 录入 PAT。', {
          action: 'open_settings'
        })
      }
      const requestedRepo = input?.repo?.trim()
      const repo = requestedRepo && requestedRepo.length > 0 ? requestedRepo : (pin.repo ?? DEFAULT_RELAY_REPO)
      const visibility = input?.visibility ?? pin.visibility ?? 'public'
      // Relay repos created by older builds were auto-initialised on `master`
      // (or whatever the account default is); deploy to the repository's real
      // default branch so the workflow file is dispatchable. A freshly created
      // empty repo gets its first branch as the default.
      let branch = pin.branch.trim().length > 0 ? pin.branch : 'main'

      const createPat = await requirePat('repo.create', '创建替身仓库')
      const createClient = clientFor(createPat)
      let repoInfo = await findRepoOrNull(createClient, owner, repo)
      if (repoInfo === null) {
        try {
          repoInfo = await createClient.createRepo({
            name: repo,
            private: visibility === 'private',
            autoInit: false,
            description: 'Bighub relay (managed by Bighub)'
          })
          logger.info('relay', 'created relay repo', { owner, repo, visibility })
        } catch (err) {
          // Another machine may have created it first; reuse.
          if (isBighubError(err) && err.errorClass === 'invalid_request') {
            repoInfo = await findRepoOrNull(createClient, owner, repo)
          }
          if (repoInfo === null) throw wrap(err, '创建替身仓库')
        }
      }
      if (repoInfo === null) {
        throw new BighubError('internal', '无法创建或读取替身仓库。', { detail: `${owner}/${repo}` })
      }
      if (repoInfo.defaultBranch !== null && repoInfo.defaultBranch.trim().length > 0) {
        branch = repoInfo.defaultBranch.trim()
      }
      const { result } = await inject(owner, repo, branch, visibility, repoInfo.htmlUrl || null)
      return result
    },

    async upgrade(): Promise<RelayDeployResult> {
      const pin = options.getPin()
      if (pin.owner === null || pin.owner.length === 0 || pin.repo === null || pin.repo.length === 0) {
        throw new BighubError('not_configured', '尚未部署替身，无法升级。请先部署替身。', {
          action: 'open_settings',
          detail: 'relay pin is empty'
        })
      }
      const branch = pin.branch.trim().length > 0 ? pin.branch : 'main'
      const { result } = await inject(pin.owner, pin.repo, branch, pin.visibility, null)
      return result
    },

    async status(): Promise<RelaySummary> {
      const pin = options.getPin()
      const summary: RelaySummary = {
        configured: pin.owner !== null && pin.owner.length > 0 && pin.repo !== null && pin.repo.length > 0,
        owner: pin.owner,
        repo: pin.repo,
        visibility: pin.visibility,
        version: null,
        schema: null,
        deployedAt: null,
        deployedCommit: null,
        lastSelfCheck: null,
        repoUrl: null
      }
      if (!summary.configured || pin.owner === null || pin.repo === null) return summary
      const readPat = await requirePat('github.read', '读取替身状态')
      const client = clientFor(readPat)
      let repoInfo: Awaited<ReturnType<GithubApi['getRepo']>>
      try {
        repoInfo = await client.getRepo(pin.owner, pin.repo)
      } catch (err) {
        if (isBighubError(err) && err.errorClass === 'target_not_found') {
          return { ...summary, configured: false }
        }
        throw err
      }
      summary.repoUrl = repoInfo.htmlUrl
      const branch = pin.branch.trim().length > 0 ? pin.branch : 'main'
      try {
        const refs = await client.listRefs(pin.owner, pin.repo)
        const branchRef = refs.find((ref) => ref.ref === `refs/heads/${branch}`)
        summary.deployedCommit = branchRef?.sha ?? null
        const versionFile = await client.getFile(pin.owner, pin.repo, VERSION_FILE_PATH, branch)
        if (versionFile !== null) {
          const parsed = parseTemplateVersion(versionFile.content.toString('utf8'))
          summary.version = parsed.version
          summary.schema = parsed.schema
        }
      } catch (err) {
        if (!isBighubError(err) || err.errorClass !== 'target_not_found') throw err
      }
      return summary
    },

    relayKey: resolveRelayKey
  }
}
