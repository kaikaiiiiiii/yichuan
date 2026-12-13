/**
 * Screen 5 — 设置 (GUI.md §6).
 *
 * Sections in this order: 账号 / Github 代码库 / OneDrive / 代理 / 替身 / 任务并发 /
 * 任务中心 / 工作区 / 通知 / 诊断 / 危险区域. One-time configuration lives here (no wizard, D57);
 * every failure is surfaced in the global error banner and points at the section
 * that owns it.
 *
 * Dangerous operations require typed confirmation and carry a static warning
 * (D56); they do not try to enumerate what would be deleted.
 */

import { useEffect, useState, type ReactNode } from 'react'
import type { DoctorReport, PermissionItem, ProxyMode, RelayDeployJob, SelfCheckResult } from '../../core/types'
import { PERMISSION_INVALID_DETAIL, PERMISSION_META, PERMISSION_UNVERIFIED_DETAIL, RELAY_DEPLOY_STAGES } from '../../core/types'
import { RELAY_DEPLOY_STAGE_LABELS } from '../../shared/labels'
import { api, openExternal } from '../api'
import { formatBytes, formatDateTime, formatDuration, formatRelativeTime } from '../format'
import { useApp } from '../state'
import { useNow } from '../useNow'
import { StateChip } from '../components/Badge'
import { Dialog } from '../components/Dialog'
import { PatDialog } from '../components/PatDialog'
import { isWorkspaceRoot } from '../workspace'

export function SettingsScreen() {
  const app = useApp()
  const now = useNow(30_000)
  const { snapshot } = app
  const report = snapshot.credentials.github
  const onedrive = snapshot.onedrive
  const relay = snapshot.relay
  const relayDeployments = snapshot.relayDeployments ?? []
  const relaySelfChecks = snapshot.relaySelfChecks ?? []
  const deployJob =
    relayDeployments.find((job) => job.accountId === snapshot.github.activeAccountId) ?? null
  const deploying = deployJob?.state === 'running'
  const selfCheckJob =
    relaySelfChecks.find((job) => job.accountId === snapshot.github.activeAccountId) ?? null
  const selfChecking = selfCheckJob?.state === 'running'

  const [patTarget, setPatTarget] = useState<{ item?: PermissionItem } | null>(null)
  const [removePatOpen, setRemovePatOpen] = useState(false)
  const [permissionsOpen, setPermissionsOpen] = useState(false)
  const [concurrencyDraft, setConcurrencyDraft] = useState(String(snapshot.taskConcurrency))
  const [concurrencyError, setConcurrencyError] = useState<string | null>(null)
  const [retentionDraft, setRetentionDraft] = useState(String(snapshot.taskHistoryLimit))
  const [retentionError, setRetentionError] = useState<string | null>(null)
  const [clearCompletedOpen, setClearCompletedOpen] = useState(false)
  const [odMessage, setOdMessage] = useState<string | null>(null)
  const [proxyMode, setProxyMode] = useState<ProxyMode>(snapshot.proxy.mode)
  const [proxyHost, setProxyHost] = useState(snapshot.proxy.host)
  const [proxyPort, setProxyPort] = useState(snapshot.proxy.port > 0 ? String(snapshot.proxy.port) : '')
  const [proxyError, setProxyError] = useState<string | null>(null)
  const [selfCheck, setSelfCheck] = useState<SelfCheckResult | null>(relay.lastSelfCheck)
  const [doctor, setDoctor] = useState<DoctorReport | null>(null)
  const [clearInput, setClearInput] = useState('')
  // D66: one tab per GitHub account; only 账号 / Github 代码库 / 替身 follow it.
  const accounts = snapshot.github.accounts
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')

  useEffect(() => {
    setProxyMode(snapshot.proxy.mode)
    setProxyHost(snapshot.proxy.host)
    setProxyPort(snapshot.proxy.port > 0 ? String(snapshot.proxy.port) : '')
  }, [snapshot.proxy.mode, snapshot.proxy.host, snapshot.proxy.port])

  useEffect(() => {
    setConcurrencyDraft(String(snapshot.taskConcurrency))
  }, [snapshot.taskConcurrency])

  useEffect(() => {
    setRetentionDraft(String(snapshot.taskHistoryLimit))
  }, [snapshot.taskHistoryLimit])

  useEffect(() => {
    if (!onedrive.account || snapshot.quota) return
    void api.getQuota().catch(() => undefined)
  }, [onedrive.account?.id, snapshot.quota?.total])

  useEffect(() => {
    setSelfCheck(relay.lastSelfCheck)
  }, [relay.lastSelfCheck])

  const coveredCount = report.filter((state) => state.covered).length
  const unverifiedCount = report.filter(
    (state) => !state.covered && state.detail === PERMISSION_UNVERIFIED_DETAIL
  ).length
  const missingCount = PERMISSION_META.length - coveredCount - unverifiedCount
  const patConfigured = coveredCount > 0
  const lastCheckedAt = report.reduce((latest, state) => Math.max(latest, state.checkedAt ?? 0), 0) || null

  // ---- account ------------------------------------------------------------
  /** Short credential summary for a tab title line (D66). */
  const credentialSummary = (account: (typeof accounts)[number]): string => {
    if (!account.hasPat) return '未配置'
    const covered = account.permissions.filter((state) => state.covered).length
    return covered >= PERMISSION_META.length
      ? '默认 PAT（全部权限项）'
      : `默认 PAT（已覆盖 ${covered}/${PERMISSION_META.length}）`
  }

  const selectAccount = (id: string): void => {
    if (id === snapshot.github.activeAccountId) return
    void app.run('切换账号', async () => {
      await api.switchAccount(id)
      await app.reload()
      return true
    })
  }

  const addAccount = (): void => {
    void app.run('添加账号', async () => {
      await api.addAccount()
      await app.reload()
      return true
    })
  }

  const startRename = (id: string, current: string): void => {
    setRenamingId(id)
    setRenameDraft(current)
  }

  const commitRename = (id: string): void => {
    const label = renameDraft.trim()
    setRenamingId(null)
    void app.run('重命名账号', async () => {
      await api.renameAccount(id, label)
      await app.reload()
      return true
    })
  }

  const removePat = async (): Promise<void> => {
    const done = await app.run('移除凭据', async () => {
      await api.removePat()
      return true
    })
    if (done) {
      setRemovePatOpen(false)
      app.toast('已移除凭据。')
      void app.reload()
    }
  }

  // ---- OneDrive -----------------------------------------------------------
  const authorize = (): void => {
    void app.run('OneDrive 授权', () => api.authorizeOnedrive()).then((result) => {
      if (!result) return
      if (result.ok) {
        setOdMessage(null)
        app.toast('OneDrive 已授权。')
        void app.reload()
      } else {
        setOdMessage(result.error ?? '授权未完成。')
      }
    })
  }

  const signOut = (): void => {
    void app.run('退出 OneDrive', async () => {
      await api.signOutOnedrive()
      return true
    }).then((done) => {
      if (done) {
        app.toast('已退出 OneDrive。')
        void app.reload()
      }
    })
  }

  // ---- relay --------------------------------------------------------------
  // Deploy and re-deploy are the same operation (D64): the path is
  // `<login>/yichuan-relay`, always derived, never configured.
  const deployRelay = (): void => {
    void app.run('启动部署', () => api.startRelayDeploy()).then((job) => {
      if (job) {
        app.toast('替身部署已在后台开始，可以继续切换账号。')
        void app.reload()
      }
    })
  }

  const runSelfCheck = (): void => {
    void app.run('启动自检', async () => {
      const job = await api.runSelfCheck(snapshot.github.activeAccountId ?? undefined)
      if (job) {
        app.toast('自检已在后台开始，可以继续切换账号。')
        await app.reload()
      }
      return job
    })
  }

  // ---- workspace / notifications -----------------------------------------
  const saveConcurrency = (): void => {
    const value = Number.parseInt(concurrencyDraft, 10)
    if (!Number.isInteger(value) || value < 1 || value > 100) {
      setConcurrencyError('任务并发上限必须是 1–100 的整数。')
      return
    }
    setConcurrencyError(null)
    void app.run('保存任务并发', async () => {
      await api.updateSettings({ advanced: { maxConcurrentTasks: value } })
      await app.reload()
      app.toast(`任务并发上限已保存为 ${value}。`)
    })
  }
  const saveRetention = (): void => {
    const value = Number.parseInt(retentionDraft, 10)
    if (!Number.isInteger(value) || value < 1 || value > 10000) {
      setRetentionError('保留数量必须是 1–10000 的整数。')
      return
    }
    setRetentionError(null)
    void app.run('保存任务保留数量', async () => {
      await api.updateSettings({ advanced: { completedTaskRetention: value } })
      await app.reload()
      app.toast(`任务中心将保留最近 ${value} 条已完成任务。`)
    })
  }
  const clearCompletedTasks = (): void => {
    void app.run('清空已完成任务', async () => {
      const removed = await api.clearCompletedTasks()
      setClearCompletedOpen(false)
      await app.reload()
      app.toast(`已清空 ${removed} 条已完成任务记录。`)
    })
  }

  /** D109: radio changes apply system/direct immediately; manual needs save. */
  const saveProxy = (): void => {
    const port = proxyPort.trim().length > 0 ? Number.parseInt(proxyPort, 10) : 0
    if (proxyMode === 'manual') {
      if (proxyHost.trim().length === 0) {
        setProxyError('请填写代理地址（IP 或域名）。')
        return
      }
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        setProxyError('端口必须是 1–65535 的整数。')
        return
      }
    }
    setProxyError(null)
    void app
      .run('保存代理', () =>
        api.updateSettings({ proxy: { mode: proxyMode, host: proxyHost.trim(), port } })
      )
      .then((settings) => {
        if (settings) {
          app.toast('代理设置已保存。')
          void app.reload()
        }
      })
  }
  /**
   * D100: workspaces are added and removed through the directory picker only —
   * no free-text path entry, so a typo can no longer become a silent root.
   * Every change is saved immediately (there is nothing to "confirm").
   */
  const workspaceRoots = snapshot.workspace.roots
  const saveWorkspaceRoots = (roots: string[], message: string): void => {
    void app
      .run('保存工作区', async () => {
        await api.setWorkspace(roots)
        return true
      })
      .then((done) => {
        if (done) {
          app.toast(message)
          void app.reload()
        }
      })
  }
  const addWorkspace = async (): Promise<void> => {
    const picked = await api.pickDirectory({
      title: '选择工作区',
      defaultPath: workspaceRoots[0] ?? undefined
    })
    if (!picked) return
    if (isWorkspaceRoot(picked, workspaceRoots)) {
      app.toast('这个目录已经在工作区列表里。')
      return
    }
    saveWorkspaceRoots([...workspaceRoots, picked], '已添加工作区。')
  }
  const removeWorkspace = (root: string): void => {
    saveWorkspaceRoots(
      workspaceRoots.filter((item) => item !== root),
      '已移除工作区。'
    )
  }

  const toggleNotifications = (enabled: boolean): void => {
    void app.run('保存通知设置', () => api.updateSettings({ notifications: { enabled } })).then((settings) => {
      if (settings) void app.reload()
    })
  }

  const toggleGithubAutoRefresh = (enabled: boolean): void => {
    void app
      .run('保存 GitHub 自动更新', () => api.updateSettings({ github: { autoRefreshRepos: enabled } }))
      .then((settings) => {
        if (settings) void app.reload()
      })
  }

  // ---- diagnostics --------------------------------------------------------
  const runDoctor = (): void => {
    void app.run('运行诊断', () => api.runDoctor()).then((result) => {
      if (result) setDoctor(result)
    })
  }

  const exportLogs = (): void => {
    void app.run('导出日志', () => api.exportLogs()).then((result) => {
      if (result) app.toast(`日志已导出到 ${result.path}`)
    })
  }

  // ---- danger zone --------------------------------------------------------
  const clearAppFolder = (): void => {
    if (clearInput !== '清空') return
    void app.run('清空任务包', () => api.clearAppFolder()).then((result) => {
      if (result) {
        setClearInput('')
        app.toast(`已清空 OneDrive 任务包（${result.removed} 个）。`)
        void app.reload()
      }
    })
  }

  return (
    <section className="screen">
      <header className="screen-header">
        <div>
          <h1 className="screen-title">设置</h1>
          <p className="screen-subtitle">所有一次性配置都在这里手工完成。APP 不做前置检查，未配置时相关操作会直接报错。</p>
        </div>
      </header>
      {/* ── 账号面板：以下三块随账号切换（D66） ─────────────────────── */}
      <div className="settings-panel settings-panel--account">

      {/* 账号标签页（D66）：每个标签是一个 GitHub 账号，只分隔 PAT / 代码库 / 替身 */}
      <div className="account-tabs" role="tablist" aria-label="GitHub 账号">
        {accounts.map((account) => (
          <div
            key={account.id}
            className={`account-tab${account.active ? ' is-active' : ''}`}
            role="tab"
            aria-selected={account.active}
            tabIndex={0}
            onClick={() => selectAccount(account.id)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') selectAccount(account.id)
            }}
          >
            <div className="account-tab-head">
              {renamingId === account.id ? (
                <input
                  className="account-tab-input"
                  autoFocus
                  value={renameDraft}
                  placeholder={account.login ?? '账号名称'}
                  onChange={(event) => setRenameDraft(event.target.value)}
                  onClick={(event) => event.stopPropagation()}
                  onBlur={() => commitRename(account.id)}
                  onKeyDown={(event) => {
                    event.stopPropagation()
                    if (event.key === 'Enter') commitRename(account.id)
                    if (event.key === 'Escape') setRenamingId(null)
                  }}
                />
              ) : (
                <span className="account-tab-name">{account.displayName}</span>
              )}
              {(() => {
                const accountJob = relayDeployments.find((job) => job.accountId === account.id)
                if (!accountJob || accountJob.state === 'done') return null
                return (
                  <span
                    className={`account-tab-deploying${accountJob.state === 'failed' ? ' is-bad' : ''}`}
                    title={accountJob.state === 'failed' ? '替身部署失败' : '替身正在后台部署'}
                  >
                    {accountJob.state === 'failed' ? '部署失败' : '部署中'}
                  </span>
                )
              })()}
              {(() => {
                const accountSelfCheck = relaySelfChecks.find((job) => job.accountId === account.id)
                if (accountSelfCheck?.state !== 'running') return null
                return (
                  <span className="account-tab-deploying" title="替身正在后台自检">
                    自检中
                  </span>
                )
              })()}
              <button
                type="button"
                className="account-tab-rename"
                title="重命名"
                aria-label="重命名账号"
                onClick={(event) => {
                  event.stopPropagation()
                  startRename(account.id, account.label || account.displayName)
                }}
              >
                ✎
              </button>
            </div>
            <div className="account-tab-meta">
              GitHub 账号：{account.login ?? '未登录'}
              <span className="dot">·</span>
              凭据：{credentialSummary(account)}
              <span className="dot">·</span>
              上次检查：{formatRelativeTime(account.lastCheckedAt, now)}
            </div>
          </div>
        ))}
        <button type="button" className="account-tab-add" title="添加账号" aria-label="添加账号" onClick={addAccount}>
          +
        </button>
      </div>

      {/* Github 账号（原「账号」+「Github 代码库」合并） --------------------- */}
      <SettingsSection
        title="Github 账号"
        desc="默认用同一份 PAT 覆盖全部权限项；个别权限项需要另一份凭据时，展开权限项明细单独补录。"
        actions={
          <>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => setPatTarget({})}>
              {patConfigured ? '更换 PAT' : lastCheckedAt ? '重新录入 PAT' : '录入 PAT'}
            </button>
            {patConfigured ? (
              <button type="button" className="btn btn-sm" onClick={() => setRemovePatOpen(true)}>
                移除凭据
              </button>
            ) : null}
          </>
        }
      >
        <div className="settings-meta">
          <span>GitHub 账号：{snapshot.github.user ? snapshot.github.user.login : '未登录'}</span>
          <span className="dot">·</span>
          <span>凭据：{patConfigured ? '默认 PAT（全部权限项）' : '未配置'}</span>
          <span className="dot">·</span>
          <span>上次检查：{formatRelativeTime(lastCheckedAt, now)}</span>
        </div>

        <div className="permission-collapse">
          <button
            type="button"
            className="permission-toggle"
            aria-expanded={permissionsOpen}
            onClick={() => setPermissionsOpen((open) => !open)}
          >
            <span className={`permission-toggle-icon${permissionsOpen ? ' is-open' : ''}`} aria-hidden="true">
              ▸
            </span>
            <span className="permission-toggle-title">权限项明细</span>
            <span className="permission-toggle-summary">
              <StateChip tone={coveredCount > 0 ? 'ok' : 'muted'}>
                已覆盖 {coveredCount}/{PERMISSION_META.length}
              </StateChip>
              {unverifiedCount > 0 ? <StateChip tone="warn">未验证 {unverifiedCount}</StateChip> : null}
              {missingCount > 0 ? <StateChip tone="muted">缺失 {missingCount}</StateChip> : null}
            </span>
            <span className="permission-toggle-hint">{permissionsOpen ? '收起' : '展开'}</span>
          </button>

          {permissionsOpen ? (
            <div className="permission-panel">
              <p className="permission-note">
                所有权限项默认共用同一份 PAT；「补录」只覆盖该项。fine-grained PAT
                的写权限无法在不产生副作用时预检，显示「未验证」不代表不可用。
              </p>
              <table className="data-table permission-table">
                <thead>
                  <tr>
                    <th>权限项</th>
                    <th>用途</th>
                    <th>GitHub 权限</th>
                    <th>状态</th>
                    <th className="actions-col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {PERMISSION_META.map((meta) => {
                    const state = report.find((item) => item.item === meta.item)
                    const covered = state?.covered === true
                    const unverified = !covered && state?.detail === PERMISSION_UNVERIFIED_DETAIL
                    const invalid = !covered && state?.detail === PERMISSION_INVALID_DETAIL
                    return (
                      <tr key={meta.item}>
                        <td>
                          <span className="permission-label">{meta.label}</span>
                          {meta.optional ? <span className="permission-optional">可选</span> : null}
                        </td>
                        <td className="muted">{meta.purpose}</td>
                        <td className="muted permission-hint">{meta.githubHint}</td>
                        <td>
                          <span title={state?.detail ?? undefined}>
                            {covered ? (
                              <StateChip tone="ok">已覆盖</StateChip>
                            ) : unverified ? (
                              <StateChip tone="warn">未验证</StateChip>
                            ) : invalid ? (
                              <StateChip tone="bad">失效</StateChip>
                            ) : (
                              <StateChip tone="muted">缺失</StateChip>
                            )}
                          </span>
                        </td>
                        <td className="actions-col">
                          {!covered ? (
                            <button
                              type="button"
                              className="btn btn-xs"
                              title="为该项单独录入另一份 PAT（覆盖默认 PAT）"
                              onClick={() => setPatTarget({ item: meta.item })}
                            >
                              补录
                            </button>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>

        <label className="switch-row">
          <input
            type="checkbox"
            checked={snapshot.github.autoRefreshRepos}
            onChange={(event) => toggleGithubAutoRefresh(event.target.checked)}
          />
          <span>每天自动更新远端仓库列表</span>
        </label>
        <p className="form-hint">
          {snapshot.github.remoteRepos
            ? `上次缓存：${formatRelativeTime(snapshot.github.remoteRepos.fetchedAt, now)} · ${snapshot.github.remoteRepos.repos.length} 个仓库`
            : '尚未缓存远端仓库；打开 Github 代码库后点刷新获取。'}
        </p>
      </SettingsSection>

      {/* OneDrive ----------------------------------------------------------- */}

      {/* 替身 --------------------------------------------------------------- */}
      <SettingsSection
        title="替身"
        actions={
          <>
            <button type="button" className="btn btn-sm" disabled={deploying} onClick={deployRelay}>
              {deploying ? '部署中…' : relay.configured ? '重新部署' : '部署'}
            </button>
            <button type="button" className="btn btn-sm" disabled={selfChecking} onClick={runSelfCheck}>
              {selfChecking ? '自检中…' : '自检'}
            </button>
          </>
        }
      >
        {deployJob ? <RelayDeployProgress job={deployJob} now={now} /> : null}
        {selfChecking ? (
          <p className="muted">后台自检进行中，可以继续切换账号。</p>
        ) : null}
        {selfCheckJob?.state === 'failed' ? (
          <p className="form-error">自检失败：{selfCheckJob.error?.message ?? '请重试。'}</p>
        ) : null}
        <div className="settings-meta settings-meta--stack">
          <span>
            仓库：
            {relay.owner !== null && relay.repo !== null ? (
              relay.repoUrl ? (
                <button type="button" className="link-btn" onClick={() => void openExternal(relay.repoUrl as string)}>
                  {relay.owner}/{relay.repo} ↗
                </button>
              ) : (
                `${relay.owner}/${relay.repo}`
              )
            ) : (
              '未登录 GitHub'
            )}
          </span>
          <span>
            版本：{relay.version !== null ? relay.version : '—'}
            {relay.schema !== null ? ` · schema ${relay.schema}` : ''}
            {relay.deployedAt ? ` · 部署于 ${formatDateTime(relay.deployedAt)}` : ''}
          </span>
          <span>最近自检：{formatRelativeTime(selfCheck?.at ?? null, now)}</span>
        </div>
        {selfCheck ? (
          <div className={`self-check ${selfCheck.ok ? 'self-check--ok' : 'self-check--bad'}`}>
            <span className="self-check-head">
              {selfCheck.ok ? '自检通过' : '自检未通过'}
              {selfCheck.version ? ` · 替身版本 ${selfCheck.version}` : ''}
              {selfCheck.schema !== null ? ` · schema ${selfCheck.schema}` : ''}
            </span>
            {selfCheck.message ? <span className="self-check-msg">{selfCheck.message}</span> : null}
            <span className="muted">耗时 {selfCheck.durationMs} ms</span>
          </div>
        ) : (
          <p className="muted">还没有自检记录。点「自检」会在后台发一次真正的端到端检查，期间可以切换账号。</p>
        )}
      </SettingsSection>
      </div>

      {/* ── 全局设置：不随账号变化 ─────────────────────────────────── */}
      <SettingsSection
        title="OneDrive"
        desc="只申请 AppFolder 读写权限；长期凭据只存在本机系统凭据库。"
        actions={
          onedrive.account ? (
            <>
              <button type="button" className="btn btn-sm" onClick={authorize}>
                重新授权
              </button>
              <button type="button" className="btn btn-sm" onClick={signOut}>
                退出登录
              </button>
            </>
          ) : (
            <button type="button" className="btn btn-sm btn-primary" onClick={authorize}>
              授权 OneDrive
            </button>
          )
        }
      >
        {onedrive.account ? (
          <div className="settings-meta settings-meta--stack">
            <span>
              已授权账号：{onedrive.account.displayName}
              {onedrive.account.email ? `（${onedrive.account.email}）` : ''}
            </span>
            <span>授权时间：{onedrive.authorizedAt ? formatDateTime(onedrive.authorizedAt) : '未知'}</span>
            <span>
              存储：{snapshot.quota ? `${formatBytes(snapshot.quota.used)} / ${formatBytes(snapshot.quota.total)}` : '未获取'}
            </span>
          </div>
        ) : (
          <p className="muted">尚未授权。授权后会打开浏览器完成 OAuth 回环授权。</p>
        )}
        {odMessage ? <p className="inline-error">{odMessage}</p> : null}
      </SettingsSection>

      {/* 代理 ------------------------------------------------------------- */}
      <SettingsSection
        title="代理"
        desc="只有 API 请求（GitHub、OneDrive、OAuth）走代理；库的推送/拉取仍走直连或 OneDrive + 替身，不经过代理。"
      >
        <div className="form">
          <label className="switch-row">
            <input
              type="radio"
              name="proxy-mode"
              checked={proxyMode === 'system'}
              onChange={() => setProxyMode('system')}
            />
            <span>跟随系统（含 Clash 等工具写入的 PAC）</span>
          </label>
          <label className="switch-row">
            <input
              type="radio"
              name="proxy-mode"
              checked={proxyMode === 'manual'}
              onChange={() => setProxyMode('manual')}
            />
            <span>手动输入地址和端口</span>
          </label>
          {proxyMode === 'manual' ? (
            <div className="form-row">
              <input
                type="text"
                className="input"
                placeholder="127.0.0.1 或 proxy.local"
                value={proxyHost}
                spellCheck={false}
                aria-label="代理地址"
                onChange={(event) => setProxyHost(event.target.value)}
              />
              <input
                type="text"
                className="input proxy-port"
                placeholder="7890"
                value={proxyPort}
                inputMode="numeric"
                aria-label="代理端口"
                onChange={(event) => setProxyPort(event.target.value)}
              />
            </div>
          ) : null}
          <label className="switch-row">
            <input
              type="radio"
              name="proxy-mode"
              checked={proxyMode === 'direct'}
              onChange={() => setProxyMode('direct')}
            />
            <span>强制直连（忽略系统代理与 PAC）</span>
          </label>
          {proxyError ? <p className="form-error">{proxyError}</p> : null}
          <div className="form-row">
            <button type="button" className="btn btn-primary" onClick={saveProxy}>
              保存代理设置
            </button>
          </div>
        </div>
      </SettingsSection>

      {/* 任务并发 ---------------------------------------------------------- */}
      <SettingsSection
        title="任务并发"
        desc="同时最多推进多少个任务。不同库的任务可以并发；同一个库的任务仍严格串行，按进入队列的顺序执行。"
      >
        <div className="form-row">
          <input
            className="input settings-number"
            type="number"
            min={1}
            max={100}
            step={1}
            value={concurrencyDraft}
            onChange={(event) => {
              setConcurrencyDraft(event.target.value)
              setConcurrencyError(null)
            }}
          />
          <button type="button" className="btn btn-primary" disabled={app.busy.has('保存任务并发')} onClick={saveConcurrency}>
            保存
          </button>
        </div>
        <p className="form-hint">默认 10；设为 1 即完全串行。修改后对已排队的任务立即生效。</p>
        {concurrencyError ? <p className="form-error">{concurrencyError}</p> : null}
      </SettingsSection>
      {/* 任务中心 ------------------------------------------------------------ */}
      <SettingsSection
        title="任务中心"
        desc="控制任务中心保留多少条已完成任务记录。超过上限时只裁剪最旧的已完成记录，不影响进行中、失败或失效任务。"
      >
        <div className="form-row">
          <input
            className="input settings-number"
            type="number"
            min={1}
            max={10000}
            step={1}
            value={retentionDraft}
            onChange={(event) => {
              setRetentionDraft(event.target.value)
              setRetentionError(null)
            }}
          />
          <button type="button" className="btn btn-primary" disabled={app.busy.has('保存任务保留数量')} onClick={saveRetention}>
            保存
          </button>
        </div>
        <p className="form-hint">默认 999；允许范围 1–10000。</p>
        {retentionError ? <p className="form-error">{retentionError}</p> : null}
        <div className="form-row">
          <button type="button" className="btn btn-sm" onClick={() => setClearCompletedOpen(true)}>
            清空已完成任务记录
          </button>
        </div>
      </SettingsSection>
      {/* 工作区 ------------------------------------------------------------ */}
      <SettingsSection
        title="工作区"
        desc="每个工作区是一个目录：它的一级子目录会成为本地库。工作区本身不会出现在父工作区的本地库里。"
      >
        <div className="form">
          <div className="workspace-list">
            {workspaceRoots.length === 0 ? (
              <p className="workspace-empty">还没有工作区。</p>
            ) : (
              workspaceRoots.map((root) => (
                <div className="workspace-row" key={root}>
                  <span className="workspace-label" title={root}>
                    {root}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm workspace-remove"
                    onClick={() => removeWorkspace(root)}
                    title="从工作区列表移除（不删除目录，也不影响已登记的本地库）"
                  >
                    移除
                  </button>
                </div>
              ))
            )}
          </div>
          <div className="form-row">
            <button type="button" className="btn" onClick={() => void addWorkspace()}>
              选择目录…
            </button>
          </div>
        </div>
      </SettingsSection>

      {/* 通知 --------------------------------------------------------------- */}
      <SettingsSection title="通知">
        <label className="switch-row">
          <input
            type="checkbox"
            checked={snapshot.notifications.enabled}
            onChange={(event) => toggleNotifications(event.target.checked)}
          />
          <span>启用任务完成通知</span>
        </label>
      </SettingsSection>

      {/* 诊断 --------------------------------------------------------------- */}
      <SettingsSection
        title="诊断"
        desc="一次性检查环境：GitHub / PAT / 替身这几项针对当前账号，OneDrive、本地 git/tar、工作目录是全局的。"
        actions={
          <>
            <button type="button" className="btn btn-sm" onClick={runDoctor}>
              运行诊断
            </button>
            <button type="button" className="btn btn-sm" onClick={exportLogs}>
              导出日志
            </button>
          </>
        }
      >
        {doctor ? (
          <div className="doctor-report">
            <p className="settings-meta">
              诊断时间：{formatDateTime(doctor.at)} · {doctor.ok ? '全部通过' : '存在问题'}
              {snapshot.github.user ? ` · 账号相关项用的是 ${snapshot.github.user.login}` : ''}
            </p>
            <ul className="doctor-list">
              {doctor.sections.map((section) => (
                <li key={section.name} className="doctor-item">
                  <StateChip tone={section.ok ? 'ok' : 'bad'}>{section.ok ? '正常' : '异常'}</StateChip>
                  <span className="doctor-name">{section.name}</span>
                  <span className="muted doctor-detail">{section.detail}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="muted">尚未运行诊断。</p>
        )}
        {doctor ? null : <p className="form-hint">诊断只读，不做任何修改。</p>}
      </SettingsSection>

      {/* 危险区域 ----------------------------------------------------------- */}
      <section className="card danger-zone">
        <header className="card-head">
          <h2>危险区域</h2>
          <span className="card-hint">以下操作不可撤销，需要输入确认文字。</span>
        </header>

        <div className="danger-item">
          <div>
            <h3>清空 OneDrive 上的任务包</h3>
            <p className="muted">
              无差别删除 AppFolder 里的全部任务包，用来回收配额。可能中断其它机器正在进行的任务，不做清单预览。
            </p>
            <p className="danger-warning">静态警告：其它机器上的在飞任务可能因此失败。</p>
          </div>
          <div className="danger-form">
            <input
              className="input"
              type="text"
              value={clearInput}
              placeholder="输入「清空」确认"
              spellCheck={false}
              onChange={(event) => setClearInput(event.target.value)}
            />
            <button
              type="button"
              className="btn btn-sm btn-danger"
              disabled={clearInput !== '清空' || app.busy.has('清空任务包')}
              onClick={clearAppFolder}
            >
              清空
            </button>
          </div>
        </div>
      </section>

      {clearCompletedOpen ? (
        <Dialog
          title="清空已完成任务记录"
          subtitle="将删除任务中心里全部「已完成」记录，进行中、失败、失效、已跳过和已取消的任务不受影响。"
          onClose={() => setClearCompletedOpen(false)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setClearCompletedOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={app.busy.has('清空已完成任务')}
                onClick={clearCompletedTasks}
              >
                确认清空
              </button>
            </>
          }
        >
          <p className="muted">此操作不可撤销。</p>
        </Dialog>
      ) : null}

      {patTarget ? (
        <PatDialog
          onClose={() => setPatTarget(null)}
          onDone={() => setPatTarget(null)}
          {...(patTarget.item ? { item: patTarget.item } : {})}
        />
      ) : null}

      {removePatOpen ? (
        <Dialog
          title="移除凭据"
          subtitle="将从系统凭据库删除全部 GitHub PAT。相关操作会立刻因缺少凭据而失败。"
          onClose={() => setRemovePatOpen(false)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setRemovePatOpen(false)}>
                关闭
              </button>
              <button type="button" className="btn btn-danger" onClick={() => void removePat()}>
                确认移除
              </button>
            </>
          }
        >
          <p className="muted">移除后可以重新录入。OneDrive 授权与替身 secret 不受影响。</p>
        </Dialog>
      ) : null}
    </section>
  )
}

function RelayDeployProgress({ job, now }: { job: RelayDeployJob; now: number }) {
  const stageIndex = Math.max(0, RELAY_DEPLOY_STAGES.indexOf(job.stage))
  const done = job.state === 'done'
  const failed = job.state === 'failed'
  const elapsed = formatDuration((job.finishedAt ?? now) - job.startedAt)
  const title = done ? '替身部署完成' : failed ? '替身部署失败' : '正在后台部署替身'
  return (
    <div className={`relay-deploy relay-deploy--${job.state}`} role="status" aria-label={title}>
      <div className="relay-deploy-head">
        <span className="relay-deploy-title">{title}</span>
        {job.state === 'running' ? <span className="relay-deploy-note">{job.note}</span> : null}
        <span className="relay-deploy-elapsed">{elapsed}</span>
      </div>
      <div className="relay-deploy-track" aria-hidden="true">
        {RELAY_DEPLOY_STAGES.map((stage, index) => (
          <span
            key={stage}
            className={`relay-deploy-seg${
              done || index < stageIndex ? ' is-done' : ''
            }${!done && index === stageIndex ? ' is-current' : ''}`}
            title={RELAY_DEPLOY_STAGE_LABELS[stage]}
          />
        ))}
      </div>
      <div className="relay-deploy-labels">
        {RELAY_DEPLOY_STAGES.map((stage, index) => (
          <span
            key={stage}
            className={
              !done && index === stageIndex
                ? 'is-current'
                : done || index < stageIndex
                  ? 'is-done'
                  : undefined
            }
          >
            {RELAY_DEPLOY_STAGE_LABELS[stage]}
          </span>
        ))}
      </div>
      {failed && job.error ? <p className="form-error">{job.error.message}</p> : null}
      {done ? (
        <p className="form-hint">
          {job.summary?.configured && job.summary.owner && job.summary.repo
            ? `替身已就绪：${job.summary.owner}/${job.summary.repo}`
            : '替身部署完成。'}
        </p>
      ) : null}
    </div>
  )
}

function SettingsSection({
  title,
  desc,
  actions,
  children
}: {
  title: string
  desc?: string
  actions?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="card settings-section">
      <header className="card-head">
        <div>
          <h2>{title}</h2>
          {desc ? <p className="card-desc">{desc}</p> : null}
        </div>
        {actions ? <div className="header-actions">{actions}</div> : null}
      </header>
      <div className="settings-body">{children}</div>
    </section>
  )
}
