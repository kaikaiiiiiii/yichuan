/**
 * Screen 5 — 设置 (GUI.md §6).
 *
 * Sections in this order: 账号 / OneDrive / 替身 / 工作目录 / 通知 / 诊断 /
 * 危险区域. One-time configuration lives here (no wizard, D57); every failure is
 * surfaced in the global error banner and points at the section that owns it.
 *
 * Dangerous operations require typed confirmation and carry a static warning
 * (D56); they do not try to enumerate what would be deleted.
 */

import { useEffect, useState, type ReactNode } from 'react'
import type { DoctorReport, PermissionItem, SelfCheckResult } from '../../core/types'
import { PERMISSION_INVALID_DETAIL, PERMISSION_META, PERMISSION_UNVERIFIED_DETAIL } from '../../core/types'
import { api, openExternal } from '../api'
import { formatBytes, formatDateTime, formatRelativeTime } from '../format'
import { useApp } from '../state'
import { useNow } from '../useNow'
import { StateChip } from '../components/Badge'
import { Dialog } from '../components/Dialog'
import { PatDialog } from '../components/PatDialog'

export function SettingsScreen() {
  const app = useApp()
  const now = useNow(30_000)
  const { snapshot } = app
  const report = snapshot.credentials.github
  const onedrive = snapshot.onedrive
  const relay = snapshot.relay

  const [patTarget, setPatTarget] = useState<{ item?: PermissionItem } | null>(null)
  const [removePatOpen, setRemovePatOpen] = useState(false)
  const [permissionsOpen, setPermissionsOpen] = useState(false)
  const [workspaceDraft, setWorkspaceDraft] = useState(snapshot.workspace.root ?? '')
  const [odClientIdDraft, setOdClientIdDraft] = useState('')
  const [odMessage, setOdMessage] = useState<string | null>(null)
  const [selfCheck, setSelfCheck] = useState<SelfCheckResult | null>(relay.lastSelfCheck)
  const [doctor, setDoctor] = useState<DoctorReport | null>(null)
  const [clearInput, setClearInput] = useState('')
  const [deleteRepoInput, setDeleteRepoInput] = useState('')

  useEffect(() => {
    setWorkspaceDraft(snapshot.workspace.root ?? '')
  }, [snapshot.workspace.root])

  // The client id is not part of the snapshot (it never changes at runtime);
  // load it once from the settings view.
  useEffect(() => {
    let alive = true
    void api
      .settings()
      .then((settings) => {
        if (alive) setOdClientIdDraft(settings.onedrive.clientId)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [])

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
  const saveOdClientId = (): void => {
    const value = odClientIdDraft.trim()
    void app
      .run('保存 OneDrive client id', () => api.updateSettings({ onedrive: { clientId: value } }))
      .then((settings) => {
        if (settings) {
          app.toast(value.length > 0 ? 'OneDrive 应用 ID 已保存。' : '已清空 OneDrive 应用 ID。')
          void app.reload()
        }
      })
  }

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
  const deployRelay = (): void => {
    void app.run('部署替身', () => api.deployRelay()).then((summary) => {
      if (summary) {
        app.toast(summary.configured ? `替身已就绪：${summary.owner}/${summary.repo}` : '替身部署完成。')
        void app.reload()
      }
    })
  }

  const upgradeRelay = (): void => {
    void app.run('升级替身', () => api.upgradeRelay()).then((summary) => {
      if (summary) {
        app.toast('替身已升级。')
        void app.reload()
      }
    })
  }

  const runSelfCheck = (): void => {
    void app.run('替身自检', () => api.runSelfCheck()).then((result) => {
      if (result) {
        setSelfCheck(result)
        app.toast(result.ok ? '自检通过。' : '自检未通过，请查看结果。')
        void app.reload()
      }
    })
  }

  // ---- workspace / notifications -----------------------------------------
  const chooseWorkspace = async (): Promise<void> => {
    const picked = await api.pickDirectory({ title: '选择工作目录', defaultPath: workspaceDraft || undefined })
    if (picked) setWorkspaceDraft(picked)
  }

  const saveWorkspace = (): void => {
    const value = workspaceDraft.trim()
    void app.run('保存工作目录', async () => {
      await api.setWorkspace(value.length > 0 ? value : null)
      return true
    }).then((done) => {
      if (done) {
        app.toast('工作目录已保存。')
        void app.reload()
      }
    })
  }

  const toggleNotifications = (enabled: boolean): void => {
    void app.run('保存通知设置', () => api.updateSettings({ notifications: { enabled } })).then((settings) => {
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

  const deleteRemoteRepo = (): void => {
    const value = deleteRepoInput.trim()
    const slash = value.indexOf('/')
    if (slash <= 0 || slash === value.length - 1) {
      app.notifyError(new Error('请输入 owner/repo 形式的仓库名，例如 me/old-repo。'))
      return
    }
    const owner = value.slice(0, slash)
    const repo = value.slice(slash + 1)
    void app.run('删除远端仓库', async () => {
      await api.deleteRemoteRepo(owner, repo)
      return true
    }).then((done) => {
      if (done) {
        setDeleteRepoInput('')
        app.toast(`已请求删除 ${owner}/${repo}。`)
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

      {/* 账号 ---------------------------------------------------------------- */}
      <SettingsSection
        title="账号"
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
      </SettingsSection>

      {/* OneDrive ----------------------------------------------------------- */}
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
        <div className="form-row">
          <input
            className="input"
            type="text"
            value={odClientIdDraft}
            placeholder="默认使用内置的 Bighub 共享应用"
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setOdClientIdDraft(event.target.value)}
          />
          <button type="button" className="btn btn-primary" onClick={saveOdClientId}>
            保存 ID
          </button>
        </div>
        <p className="form-hint">
          一般无需填写：安装包已内置开发者的共享应用 ID，每个用户只需授权自己的 OneDrive。
          只有自建 Azure 应用（自托管/二次开发）时才在这里覆盖；重定向地址用
          <code> http://localhost/callback</code>，且只能使用个人 Microsoft 账号的 OneDrive。
        </p>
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

      {/* 替身 --------------------------------------------------------------- */}
      <SettingsSection
        title="替身"
        desc="替身是你账号下的一个 GitHub 仓库，任务在它的 Actions 上执行。部署 = 建库 → 注入 workflow → 写 secret → 自检。"
        actions={
          <>
            <button type="button" className="btn btn-sm" onClick={deployRelay}>
              {relay.configured ? '重新部署' : '部署'}
            </button>
            <button type="button" className="btn btn-sm" onClick={upgradeRelay}>
              升级
            </button>
            <button type="button" className="btn btn-sm" onClick={runSelfCheck}>
              自检
            </button>
          </>
        }
      >
        <div className="settings-meta settings-meta--stack">
          <span>
            仓库：
            {relay.configured ? (
              relay.repoUrl ? (
                <button type="button" className="link-btn" onClick={() => void openExternal(relay.repoUrl as string)}>
                  {relay.owner}/{relay.repo} ↗
                </button>
              ) : (
                `${relay.owner}/${relay.repo}`
              )
            ) : (
              '未部署'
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
          <p className="muted">还没有自检记录。点「自检」发一次真正的端到端检查。</p>
        )}
      </SettingsSection>

      {/* 工作目录 ------------------------------------------------------------ */}
      <SettingsSection
        title="工作目录"
        desc="只是位置信息：克隆的默认落点，以及扫描「已有 .git 目录」的范围。改变它不影响已登记对象。"
      >
        <div className="form-row">
          <input
            className="input"
            type="text"
            value={workspaceDraft}
            placeholder="例如 D:\code"
            spellCheck={false}
            onChange={(event) => setWorkspaceDraft(event.target.value)}
          />
          <button type="button" className="btn" onClick={() => void chooseWorkspace()}>
            选择…
          </button>
          <button type="button" className="btn btn-primary" onClick={saveWorkspace}>
            保存
          </button>
        </div>
      </SettingsSection>

      {/* 通知 --------------------------------------------------------------- */}
      <SettingsSection title="通知" desc="任务结束（成功 / 失败 / 失效）时发系统通知。这是最小化到托盘后的唯一反馈渠道。">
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
        desc="导出日志包含本地日志与最近任务结果；遇到问题时可一并提供给维护者。"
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

        <div className="danger-item">
          <div>
            <h3>删除远端仓库</h3>
            <p className="muted">
              直接调用 GitHub API 删除仓库，与 OneDrive 无关。能否生效取决于 PAT 是否具备删除权限。
            </p>
            <p className="danger-warning">静态警告：仓库删除后无法恢复。</p>
          </div>
          <div className="danger-form">
            <input
              className="input"
              type="text"
              value={deleteRepoInput}
              placeholder="owner/repo"
              spellCheck={false}
              onChange={(event) => setDeleteRepoInput(event.target.value)}
            />
            <button
              type="button"
              className="btn btn-sm btn-danger"
              disabled={deleteRepoInput.trim().length === 0 || app.busy.has('删除远端仓库')}
              onClick={deleteRemoteRepo}
            >
              删除
            </button>
          </div>
        </div>
      </section>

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

function SettingsSection({
  title,
  desc,
  actions,
  children
}: {
  title: string
  desc: string
  actions?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="card settings-section">
      <header className="card-head">
        <div>
          <h2>{title}</h2>
          <p className="card-desc">{desc}</p>
        </div>
        {actions ? <div className="header-actions">{actions}</div> : null}
      </header>
      <div className="settings-body">{children}</div>
    </section>
  )
}
