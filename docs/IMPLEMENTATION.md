# Yichuan 实现说明 v0.1（P1）

> 本文是实现阶段的事实记录：代码由哪些模块组成、共享契约在哪、文档里留白或互斥的地方我们**怎么裁决**。
> 文档优先级：`OPERATIONS.md`（功能与操作标准）> `DESIGN.md` / `FUNCTIONS.md` / `GUI.md` > `BUILD.md` 的实现细节 > 本文。`DECISIONS.md` 是决策参考，不是标准。
> 本文只记录**实现选择**，不重复设计文档。

---

## 1. 代码结构

```
Yichuan/
├── AGENTS.md                工程约定（根目录唯一文档）
├── docs/                    全部规格文档（DECISIONS / DESIGN / … / 本文）
├── app/                     Electron 应用
│   ├── package.json         依赖、脚本、electron-builder 配置
│   ├── electron.vite.config.ts
│   ├── index.html           渲染层入口（CSP 已开）
│   ├── resources/           图标等打包资源
│   └── src/
│       ├── main/            主进程：窗口 / 托盘 / 生命周期 / IPC 注册 / safeStorage 适配
│       ├── preload/         contextBridge 暴露 `window.yichuan`
│       ├── shared/          main ↔ preload ↔ renderer 的 IPC 契约（只放类型）
│       ├── core/            服务内核（不 import electron，可在 node 里直接跑）
│       │   ├── types.ts        领域类型 + 常量 + 状态词汇（纯类型，渲染层也 import）
│       │   ├── protocol.ts     APP ↔ relay 线协议（manifest / status / 包布局 / OD 路径）
│       │   ├── ports.ts        外部能力接口（GitHub / Graph / OAuth / 命令执行 / 密钥库…）
│       │   ├── errors.ts       错误分类学与 YichuanError
│       │   ├── api.ts          YichuanService 门面接口（唯一状态源的方法集）
│       │   ├── util/           纯工具：ids、json 原子读写、logger、sha256、路径、exec、archive、git
│       │   ├── crypto/         YIC_KEY 生成 / ChaCha20-Poly1305 封装
│       │   ├── db/             SQLite（node:sqlite）连接、schema、事务
│       │   ├── config/         config.json 读写、默认值、迁移
│       │   ├── credentials/    凭据库（按权限项）、safeStorage 后端适配在 main
│       │   ├── github/         GitHub API 客户端（含 dispatch / run / secret / Git Data API / sealed box）
│       │   ├── onedrive/       Graph 客户端（上传会话 / 区间下载 / 列目录）+ OAuth 回环
│       │   ├── relaydeploy/    替身模板装载、单动作部署（覆盖）、自检
│       │   ├── objects/        本地索引、工作目录扫描、本地 git 检查、探测
│       │   ├── tasks/          任务引擎：打包 → 上传 → dispatch → 轮询 → 对账 → 应用 → 清理
│       │   │   └── kinds/      四种任务在 APP 侧的处理器（push / fetch / snapshot / export）
│       │   ├── services/       YichuanService 实现（唯一状态源）+ 本地 HTTP server
│       │   ├── testing/        测试替身：假 GitHub / 假 Graph / 内存密钥库 / 临时目录 / e2e harness
│       │   └── __tests__/      node:test 单测 + 端到端测试
│       └── renderer/        React 界面（只读快照 + 事件）
└── relay/                   替身模板（整目录注入替身库）
    ├── .github/workflows/yic.yml
    ├── relay/
    │   ├── version.mjs         RELAY_VERSION / MANIFEST_SCHEMA 声明
    │   ├── main.mjs            入口：解析 YIC_TASK、校验、分发、日志纪律
    │   ├── crypto.mjs          YIC_KEY 解封（ChaCha20-Poly1305）
    │   ├── od.mjs              Graph 读写：上传会话、区间下载、幂等删除
    │   ├── git.mjs             git 薄封装（clone/fetch/bundle/push/archive）
    │   ├── archive.mjs         tar 解包/打包（系统 tar）
    │   ├── log.mjs             受限日志（只允许 txn/kind/bytes/耗时/错误类别）
    │   └── kinds/              doctor / push / fetch / snapshot / export
    └── test/                   node:test（零依赖，node --test 直接跑）
```

**内核不依赖 Electron**：`core/**` 只 import `node:*` 与自身；所有外部能力走 `ports.ts`。
测试用 `tsconfig.test.json` 编译成 CommonJS 到 `out-test/`，`node --test out-test/` 运行。

---

## 2. 数据落盘（默认 `%APPDATA%/Yichuan`，可选便携 `<程序>/data/`，D90）

**默认**数据目录是 `%APPDATA%/Yichuan`（各平台等价目录），不会因为程序目录里没有 `data/` 而做任何迁移。用户在程序目录手动建立 `data/` 子目录后，APP 直接切换到该目录并**按原样使用**；两个目录之间**不自动复制**，便携模式也不会带入旧 appdata 数据。开发态的可选便携目录是 `<repo>/app/data`；打包态是可执行文件旁的 `data/`，因此使用便携模式时安装目录必须可写。

| 文件 | 内容 | 备注 |
|---|---|---|
| `yichuan.db` | SQLite（`node:sqlite`）：`tasks` 每任务一行、`objects` 每本地库对象一行、`remote_repos`/`remote_repo_caches` 每账号远程缓存 | WAL；启动时自动从同目录旧 `index.json`/`tasks.json` 导入并改名为 `.migrated` |
| `config.json` | 小型 `AppConfig`（**无凭据、无 repoCache**） | 原子写（tmp + rename），带 `schema` |
| `<发布目录>/.yic/publish` | 发布目标：`remote` / `branch` / `lastUpdate` 三行文本；`.yic/.gitignore` 内容为 `*` | 由目录自己持有，snapshot 排除 `.yic` |
| `secrets.json` | 经 `safeStorage` 加密后的密文 | 密钥库后端在 main；内核只认 `SecretBackend` |
| `service.json` | 本地 HTTP 端口 + 令牌 | 0600；令牌不回传渲染层 |
| `runtime/` | Electron 的 userData（Chromium 缓存 / Local Storage） | `app.setPath('userData', <data>/runtime)`，与配置文件隔离 |
| `logs/app.jsonl` | 结构化日志 | 环形保留（默认 2000 行） |
| `packages/<txn>/` | 任务包 / bundle 临时文件 | 任务结束后删除 |

SQLite 的 `tasks`/`objects` 行内保存完整 JSON 载荷（便于无损沿用旧 schema）；远程仓库缓存按 `account_id + full_name` 一行一个仓库。`config.json` 只保留账号身份、设置、relay 状态等小数据。

`safeStorage` 不可用时（例如 Linux 无 keyring）：`SecretBackend.available === false`，
凭据功能直接报 `not_configured`，**不降级成明文**。

---

## 3. 任务引擎

**唯一状态源**：`services/YichuanServiceImpl`。渲染层只拿 `AppSnapshot` + `ServiceEvent`。
**状态是派生的**（DESIGN §5.1）：`yichuan.db` 的 `tasks` 表只持久化「任务被创建」及输入；每次对账从三个源重推：

1. **OD 上的文件**：`in/<txn>.tar` 是否还在、`out/<txn>.tar` 是否出现；结果包里的 `status.json`。
2. **远端 ref**：GitHub API 读目标分支，与 `base` / `targetSha` 比对。
3. **run 状态**：dispatch 返回的 run id（D53）或回到 `GET /actions/runs` 的时间窗兜底匹配；`status` + `conclusion`。

对账结局映射（DECISIONS §4）：

| 结局 | 判据 | 引擎动作 |
|---|---|---|
| 未发出 | 上行：包在 OD、无 run；下行：无 run 且无结果包、超过宽限期 | `failed`（可重发）或等待 |
| 在飞 | run queued / in_progress | `in_flight` |
| 跑败 | run completed 且 conclusion 非成功 | 上行按 D60 推断：远端变了→`non_fast_forward`，没变→`auth`/`internal`；下行读结果包 `status.json` |
| 待应用 | 远端已是目标值，下行结果包存在 | 下载并应用（fetch / export / clone） |
| 已完成 | 远端已是目标值 / 结果已应用 | 更新 `bases`、清 OD 自己的包（D50）、`done` |
| 失效 | 基点漂移 / 包损坏 / run 结束但远端未变 / 超宽限期无 run | `invalid` |

**触发时机**：`init()` 一次、后台每 `advanced.pollIntervalMs`（默认 5s，只处理未完成任务）、
用户手动 `refresh()`、任何任务完成视作一次刷新（D46）。

**上行不写 OD**（D60/OPERATIONS.md §6）：push / snapshot 的结果只体现在远端 ref 与 run 日志里。
**下行只有一次 OD 传输**：结果包同时携带 `status.json` + `log.txt`（成功或失败都一样），不再单独写 status 文件。

**任务标识**：`YYYYMMDDTHHMMSS-<6 hex>`（UTC，可排序、跨机唯一，D31）。

**并发**：D83 起引擎同时推进最多 `advanced.maxConcurrentTasks`（默认 10）个任务；调度器按条件 FIFO 选择，同一 `objectId` 的任务严格串行，不同对象可并发。引擎内部仍以「多条任务记录 + 每条独立对账」建模，并发只改变调度，不改变数据模型。

---

## 4. 协议落地（与文档的差异及裁决）

| # | 文档留白 / 冲突 | 本实现 |
|---|---|---|
| P1 | 旧版替身文档用 zip；BUILD 说系统工具不一致时改 tar | **统一用 tar**（成员路径见 `protocol.ts`）。Windows 10+ 自带 `bsdtar`，runner 有 GNU tar；两侧行为一致，无需额外压缩库。 |
| P2 | DESIGN §4.3「先写状态、后写结果包」+ §4.4 `status/` 目录；OPERATIONS.md §6「下行只写一个小包」 | 以 **OPERATIONS.md §6 + D36** 为准：**下行一次写一个结果包**，`status.json` 在包内；不设 `status/` 目录。上行不写 OD。DESIGN §4.3 / §4.4 已按此修订。 |
| P3 | D53 说 dispatch 返回 run id；现实中 `workflow_dispatch` 常返回 204 | 客户端优先读响应体 `workflow_run_id`/`run_url`；没有则按 `dispatch 时间窗 + event=workflow_dispatch + 未被认领` 兜底匹配（BUILD 风险 #2 的处置）。匹配结果回写任务记录，**不靠 run 名字**。 |
| P4 | DESIGN §4.2「上行 manifest 在包里」；OPERATIONS.md §3 `YIC_TASK` 就是 manifest | `YIC_TASK` **始终是完整 manifest**（自包含，D33），上行包内再放一份 `manifest.json` 供包自证；没有额外 OD 传输。 |
| P5 | D13 短期 OD 凭据 | APP 每次任务前用 refresh token 换 access token，**封装后**放进 manifest；过期/失效由对账重发（重新封装）。 |
| P6 | D49 标准远端跟踪 ref | 应用结果时 `git fetch <bundle> +refs/heads/*:refs/remotes/origin/*`；`yichuan` 自己另记 `bases`（索引里的基点），remote 配置不改写。 |
| P7 | OPERATIONS.md §4.1 depth 浅取未验证（BUILD 风险 #4） | relay 先 `fetch --depth`，基点对象仍缺失则**降级全量取该 ref**，日志记一行 `depth_fallback`。 |
| P8 | D34 扫描遇 `.git` 剪枝 | 扫描器遇到 `.git` 目录/文件即视为仓库并停止下钻；linked worktree（`.git` 是文件且指向 worktrees）跳过。 |
| P9 | GitHub secret 写入需要 libsodium sealed box | 主进程/内核不引 npm 运行时依赖的约束下，**内置一份最小 NaCl sealed-box 实现**（`core/github/sodium.ts`，X25519 用 node:crypto，XSalsa20-Poly1305 纯 TS），用 libsodium 生成的向量做单测。见 §7。 |
| P10 | F01「按权限项分别保存 PAT」 | 密钥库键为 `github.pat.<item>`。**默认只有一份 PAT**：录入时写入全部权限项，设置页的权限项默认折叠，展开后可为单项「补录」另一份 PAT（只覆盖该项）。探测：classic token 读 `x-oauth-scopes`，fine-grained token 用能力端点探测；无法无副作用验证的写权限显示「未验证」，但仍由默认 PAT 支撑。 |
| P11 | GUI.md 六个状态词 | `SyncBadge` 枚举 + 渲染层文案表；`syncing` 由未完成任务的 `objectId` 派生。 |
| P12 | 本地 HTTP 令牌（DESIGN §2.1） | `service.json` 生成随机 32 字节令牌；仅监听 `127.0.0.1`；除健康检查 `GET /api/ping`（只返回版本/端口/path 无关信息）外，所有路由要求 `x-yichuan-token`；HTTP 服务由 **核心服务**（`core/services/httpServer.ts`）在 `init()` 时启动、`dispose()` 时停止——它属于 APP 服务的一部分（D20），主进程只负责生命周期与展示。 |
| P13 | BUILD §2 把 `http.ts` 放在 main/ | 实现放在 `core/services/httpServer.ts`（可在 node 里直接测）；`main/` 只保留生命周期与 IPC。属于同一职责，位置按"内核可单测"原则调整。 |
| P14 | OD OAuth 回环地址 | 浏览器侧 redirect URI 用 **`http://localhost:<随机端口>/callback`**，服务器仍只绑 `127.0.0.1`。原因：Entra 只对 `localhost` 回环忽略端口（RFC 8252），且门户不允许添加 `http://127.0.0.1` 形式的重定向 URI。应用注册需登记 `http://localhost/callback`。 |
| P15 | OD 授权 scope | 默认 `Files.ReadWrite.AppFolder User.Read offline_access`。`User.Read` 供设置页显示账号（Graph `/me`）；`Files.ReadWrite.AppFolder` 仅个人 Microsoft 账号可用——工作/学校账号的 OneDrive 不在 v1 范围（见 ONEDRIVE_SETUP.md §0）。 |
| P16 | OD client id 的分发形态（D15） | 采用与 Joplin/rclone 相同的共享应用模式：开发者的多租户+个人账号应用 client id **写死**在 `core/config/builtin.ts`，随安装包分发；每个用户授权自己的 OneDrive，token 只存本机。client id 是公开标识、无 secret（PKCE 公开客户端）。**应用内不提供填写/覆盖入口**；`config.json` 中的旧值在加载时被强制覆盖为内置值，更换应用需改源码并重新构建。 |
| P17 | Windows 原生目录选择器崩溃 | 现象：部署/设置工作目录期间 `electron.exe` 在 `explorerframe.dll_unloaded` 崩溃（Windows 11 26200 + Electron 45.4.1，BEX64/c0000005）。处理：目录选择改为**同步 API**（对话框在 UI 线程，窗口不会在对话框存活期间被隐藏/销毁）、单飞防重入、先恢复并聚焦父窗口、只在 `defaultPath` 存在时传入、去掉 `createDirectory`；对话框 open/close/error 写入本地日志。JS 未捕获异常/未处理拒绝也改为记录并提示，不再静默退出。 |
| P18 | 替身仓库默认分支 | 旧实现建库时 `autoInit:true` 会生成 `master`，而部署/派发用 `main`，workflow 不在默认分支上会导致 `workflow_dispatch` 不可用。现在建库用 `autoInit:false`（首推分支即默认分支），并在部署到已有仓库时取仓库真实的 `defaultBranch`（兼容旧版已建的 `master` 仓库），pin 与自检都用该分支。 |
| P19 | Electron 下的 ChaCha20-Poly1305 | Electron 45.4.1 的 Node 使用 BoringSSL，`crypto.getCiphers()` 中没有 `chacha20-poly1305`，`createCipheriv` 直接抛 `Unknown cipher`；系统 Node/OpenSSL 与 Actions runner 都有。Relay 协议固定该算法，因此 APP 侧改为纯 JS AEAD（`crypto/chacha20poly1305.ts`，复用已测试的 Poly1305），并用 RFC 8439 向量、`node:crypto` 随机向量和 relay 双向解密互操作验证。 |
| P20 | 替身模板 workflow 路径与首检 | ① workflow 原写 `node relay/relay/main.mjs`，但模板根是 `relay/`，部署后代码实际在 `relay/main.mjs`；已改为 `node relay/main.mjs` 并更新模板测试。② 全新 AppFolder 没有 `in/`、`out/`；个人 OneDrive 对 `POST /special/approot/children` 会返回 `400 invalidRequest`，而**向子路径 PUT 内容会自动创建父目录**。APP/relay 创建目录改为：PUT 一个零字节 `.yichuan-folder` 标记，再 DELETE 标记（目录保留）。③ ≤1 MiB 的结果/状态包改用普通 PUT，避免 upload session 的首包竞态；upload session 路径保留给大包。④ relay 失败事件增加 HTTP status（不记录 URL/路径/token），便于定位 `od_error`。 |
| P21 | 代码库网格 + 右侧属性抽屉 | 侧栏改为纯导航（代码库 / 任务中心 / 设置）；对象列表移到工作区的普通圆角矩形卡片网格（名称大字置顶，图标+远端小字在下，底部署上次检查；多 remote 显示“多个远端”）；选中对象不再整屏替换，而是在 `workspace` 右侧渲染 `detail-drawer`，网格保持可见并高亮选中卡片。`ObjectRecord.remoteCount` 在新增/扫描时写入，旧索引启动后后台补读；窄窗口（≤1080px）抽屉改为固定覆盖；`Esc` / `×` 关闭。原详情页组件保留，增加 `onClose` 与抽屉内排版。 |
| P22 | Github 代码库 + 远端仓库缓存 | 侧栏新增 `Github 代码库`（原`代码库`改名`本地库`）。`GET /user/repos?affiliation=owner` 的结果写入远端仓库缓存（早期在 `config.github.repoCache`；D90 起在 SQLite 的 `remote_repos`/`remote_repo_caches`，`fetchedAt + repos`），打开页面只读缓存；标题右侧刷新 icon 手动拉取。`config.github.autoRefreshRepos` 控制每日更新：服务启动后及每小时检查缓存是否超过 24h，过期则后台刷新。远端仓库属性抽屉提供“在 GitHub 打开”和删除仓库（输入 `owner/repo` 确认）；设置危险区域只保留清空 OD 任务包。删除成功后同时从缓存移除该仓库。 |
| P23 | 本地 remote 列表 + 本地/远端跳转 | `ObjectRecord.remotes` 缓存 `git remote -v` 行（`name/url/githubFullName`），新增时写入、旧索引启动后台补读；详情打开时再经 `listObjectRemotes` 实时读一次。本地仓库属性抽屉新增“远端路径”卡片列出全部 remote（长 URL ellipsis + title 全文）。任一本机 remote 与 Github 代码库缓存中的 `owner/repo` 匹配时，本地详情显示“跳到远端”，远端详情显示“跳到本地”；只切换 `View`，不发起网络请求。 |
| P24 | 添加目录与发布解耦 | `addDirectory(path)` 只看**当前目录下是否有 `.git`**（不向上找父仓库）：有则按 repo 对象登记，无则按普通目录登记。添加对话框不再选类型或填发布目标。普通目录详情提供 `initLocalGit`（原地 git init）和 `publishDirectory`（在发布对话框里填发布远端 URL；目标不存在时可创建空仓库，默认私有，再入 snapshot 任务）。发布会把目标写入 `.yic/publish`。 |
| P25 | 非当前分支推送的目标提交 | `preparePush` 原来取 `HEAD` 作为 targetSha，批量同步非当前分支时会把当前分支 SHA 当成目标；relay 实际推的是目标分支，APP 对账因此报“run 成功但 ref 未达到目标”。改为 `git rev-parse <target ref>` 解析目标分支 SHA，bundle、targetSha 与对账统一使用它；新增 e2e 覆盖非当前分支推送且不移动当前分支。 |
| P26 | 目录属性归目录（schema 2） | `index.json` 只保留 `id/path/transport/bases/lastProbe/timestamps`；`kind` 由直接 `.git` 标记决定，name 取 basename，remote/remotes/currentBranch 每次扫描 git，发布目标读写 `.yic/publish`。启动迁移旧 `target` 到 `.yic/publish` 并写 schema 2；`refresh`/`probe`/详情读取会重新扫描，另有 5s 的轻量 `.git`/`.yic/publish` 存在性 watcher。`.yic/.gitignore` 为 `*`，snapshot 排除 `.yic`。 |
| P27 | 按 remote 决定传输路径（D79） | 保存 transport 永远允许；引擎 `resolveTransport` 按仓库偏好/全局选择，任务目标不是 GitHub 时强制 `git`。服务层按 `branch.<name>.remote` 解析分支路线：GitHub 分支显式传 GitHub target，非 GitHub 分支传 `transport: 'git'` 且只允许当前分支；`syncObject` 对非 GitHub 路线入队 pull+push 两个 git 任务，不再要求 GitHub 探测。`inspectRepo` 在 origin 非 GitHub 时选第一个 GitHub remote 作为主 remote，`BranchStatus.upstreamRemote` 保留真实路线。传输面板红字提示，不走顶部 ErrorBanner。 |
| P28 | 多选与批量操作（D81） | 渲染层每屏独立 `useMultiSelect`：显式开启、卡片圆点、Shift 范围、筛选感知的全选/全不选；选择状态通过 `AppContext.batchSelection` 交给外壳渲染独立批量抽屉。服务层 `batchSyncObjects` / `batchPublishObjects` / `batchCloneRepos` / `batchDownloadRepos` 逐项预检并复用单库操作（远程批量抽屉的根目录由 clone/download 共用；`batchDownloadRepos` 接收可选远程分支名并写入 export 任务 target），跳过项写入 `state='skipped'` 的任务记录；`TaskRecord` 增加 `batchId/batchLabel/accountId`，任务引擎按 `accountId` 解析对应账号的 PAT、替身 pin 和 YIC_KEY。任务中心增加「已跳过」分组，跳过仍计入历史保留。 |
| P29 | 本地库存在性刷新（D82） | `pruneMissingObjects()` 遍历索引：`remote://` 跳过；`fs.stat` ENOENT/ENOTDIR 或目标不是目录则 `index.remove` 并返回 `{id,name,path}`；EACCES/IO 错误写入 `failed` 而不删除。只发一次 `objects-pruned` 事件，不触发扫描/探测。本地库工具栏按钮调用该服务，toast 报告移除数/无法检查数，然后 reload。 |
| P30 | 任务并发调度（D83） | 引擎队列从单 worker 改为 `pump()`：按 `advanced.maxConcurrentTasks` 维护活跃任务数，`runningObjects: Map<objectKey, taskId>` 保证同一对象只跑一个任务。`takeRunnableTask()` 从队首扫描，跳过对象正忙的任务，因此条件 FIFO；无 `objectId` 的任务用 `task:<id>` 独立键。批量下载改为先对全部仓库做预检并同时 `pullFilesToLocal`（每个内部等待自己的 export 任务），让引擎并发槽位真正被填满。设置页新增任务并发上限，config 迁移/校验补 1–100 约束。 |
| P31 | 远端分支持久缓存（D84） | `GithubRepo` 增加可选 `branches`/`branchesFetchedAt`；`listRemoteBranches` 先查 30 秒内存缓存和账号仓库缓存，`refreshRemoteBranches` 强制请求 GitHub 并写回账号缓存、发快照事件。详情页展开按钮先渲染 `repo.branches`，后台刷新时保留旧列表，只显示按钮旁小 spinner；切换仓库时重置展开状态，避免把上一个仓库的分支状态带过来。 |
| P32 | 替身部署后台 job（D85） | `RelayDeployer.deploy(onProgress)` 在仓库/模板/密钥阶段回调；`YichuanService.startRelayDeploy()` 创建 `RelayDeployJob` 后立即返回，后台执行并写快照。job 带 `accountId`，部署器按账号缓存；`runPostDeploySelfCheck(accountId)` 和自检 doctor 任务都显式使用该账号。设置页订阅 `snapshot.relayDeployments`，用五段进度条展示；账号 tab 显示部署中。`switchAccount` 只拦截无 `accountId` 的旧任务。 |
| P33 | 工作目录一级扫描（D87） | `scanner.ts` 不再递归：只读工作目录的直接子目录，按 `.git` / `.yic/publish` / 都没有分类为 `repo` / `publish` / `plain`，跳过隐藏目录、`node_modules` 和系统目录。`ScanCandidate` 增加 `kind`；`ScanDialog` 默认全选所有新候选，通过 `addDropped` 一次登记（内部走 `addDirectory`，不再误用 `addRepo`）；本地库工具栏增加扫描入口，空状态卡片文案同步更新。**P34 已改为自动扫描并删除 ScanDialog。** |
| P34 | 工作目录自动扫描 + 新增 badge（D88） | 服务启动时在 `init()` 中先 `autoScanWorkspace()`，之后每 30 秒扫描；新增对象通过 `addLocalObjectAt(path, true)` 写入 `isNew: true`（`index.json` 只持久化 true）。`markObjectSeen(id)` 清除标记并持久化。`ObjectRecord.isNew` 在 store 的 `toStored`/`coerceRecord` 中往返保留。GUI 移除扫描按钮/对话框，`RepoFolder` 用 `repo-folder-badges` 容器把「新增」badge 放到现有 badge 左侧；正常点击卡片时先异步 `markObjectSeen` 再打开抽屉，打开抽屉逻辑不变。 |
| P35 | 草稿任务取消（D89） | `TaskEngine.cancel(id)` 只接受 `draft` + `dispatchedAt=null` 且不在 `busy` 中的任务；同步从 `queue/queued` 移除后写 `state='cancelled'` 并记录 note。`cancelDrafts()` 遍历当前草稿逐个取消。`TaskState`/标签/终态/历史 trim/托盘活跃数都加入 `cancelled`；任务中心新增「已取消」分组、行级「取消」和顶部「取消所有草稿」；引擎一旦开始执行或派发则拒绝取消，D44 不变。 |
| P36 | SQLite + 可选便携数据目录（D90） | 新增 `core/db/database.ts`，使用内置 `node:sqlite` 建立 `tasks`/`objects`/`remote_repos`/`remote_repo_caches` 表；`TaskStore`/`ObjectIndex` 从 JSON 全文重写改为按行写入，并在首次加载时把同目录旧 `tasks.json`/`index.json` 导入 SQLite 后改名为 `.migrated`。`config.json` 的 `repoCache` 启动时导入 DB 并从磁盘清除。`main/paths.ts` 默认数据目录保持 `%APPDATA%/Yichuan`；仅当程序目录存在用户手动创建的 `data/` 子目录时切到便携模式，两个位置之间不复制/迁移；Chromium userData 跟随当前数据目录。 |
| P37 | 自检后台按账号并发（D91） | `runSelfCheck(accountId?)` 立即创建 `RelaySelfCheckJob` 并返回，doctor 任务携带 `accountId`；每个账号一个 job（`relaySelfCheckJobs`），运行中重复点击返回现有 job。后台等待任务结束，把 `relay.lastSelfCheck` 包装为 job.result；失败/超时写入 job.error。`AppSnapshot.relaySelfChecks` 暴露状态，账号 tab 和设置页展示「自检中」；自检不再进入 `withBusy`，因此不阻塞账号切换。 |
| P38 | 设置页清理与任务保留（D92） | 移除 app 级 `transport` 配置/校验/快照字段和设置页分区，引擎默认 relay（不可用回退 git），仓库级 transport 保留。新增 `advanced.completedTaskRetention`（999，1–10000）、`AppSnapshot.taskHistoryLimit`、`clearCompletedTasks()` 与设置页二次确认；`TaskStore.trim(limit)` 由引擎按当前配置调用，`clearCompleted()` 只删除 done。OneDrive 授权时补拉 quota，`getQuota()` 发出快照事件，设置页在配额缺失时自动补拉。 |
| P39 | 按目标仓库选账号（D93） | `syncObject` 对每个分支解析 route 后，用 `accountForOwner(route.github.owner)` 取任务账号；`probes.probe(object, accountId)` 支持按 remote/target owner 选择 PAT；失败任务重试通过 `TaskEngineDeps.accountIdForTarget` 重新绑定 owner 账号。新增 e2e push 用例：当前账号无权限时，sync 仍用目标 owner 账号完成任务。 |
| P40 | 每库替身账号选择（D94） | `ObjectRecord.accountId` + SQLite `objects` 数据字段；`setObjectAccount` / `setObjectAccount` IPC；`accountForObject` 优先显式账号，其次 remote/target owner；`createTask`、`syncObject`、`probeObject`、重试与任务完成探测都走它。抽屉「传输方式」下增加「使用替身」下拉，默认选中 owner 匹配账号，切换即时保存。 |
| P41 | `HEAD` 哨兵解析（D95） | `prepareFetch` / `prepareExport` 先保留原始 `target.ref`，用原始值判断 `''` / `HEAD`，再 `fullRef` 与 `resolveDefaultBranch`；解析结果同时进 manifest 和 task.target。新增测试断言无分支 clone 的 target 是 `refs/heads/main` 且状态 done。 |
| P42 | 2026-11-28 审计修复（D96） | 恢复移除菜单、发布目标编辑；dispatch `return_run_details` + run-name txn 匹配 + 假 GitHub 204 路径；retry 补四字段；selfcheck sink 带账号；pollRun 连续失败计数；重启后 deadline；多账号 PAT、radio 同步、批量分支空值、下载超时补登记；Graph 网络重试、空目录空 tar、token single-flight、joinLocalPath、批量账号同步。 |
| P43 | 账号上次检查持久化（D97） | `buildSnapshot` 把 live PAT report 写回 active account；`switchAccount` 切走前再写一次；`buildAccountViews` 统一读持久化字段。新增账号切换时间回归用例。 |
| P44 | 终态任务进度条（D98） | `TaskRow` 对非 active 状态把 phase 视为完成末尾，阶段标签改用 `TASK_STATE_LABELS`；CSS 增加 failed/invalid/skipped/cancelled 的整段着色；`pollRun` 在 run 完成时把下行 phase 切到 download；doctor 失败结果包等待改为 5s。 |
| P45 | 多根工作区（D99） | `WorkspaceConfig.roots` + migrate 兼容旧 `root`；`scanWorkspace` 接收 `roots[]`（去重、忽略缺失根）；快照/settings 暴露 `{ roots, validRoots }`；`setWorkspace(string[])`；设置页 textarea；新增 `renderer/workspace.ts`（最长前缀归属、首个有效根、标签）；本地库下拉筛选并复用 `visibleIds` 走搜索/多选。 |

---

## 5. 关键模块接口

见 `src/core/api.ts`（门面）、`src/core/ports.ts`（外部能力）、`src/core/protocol.ts`（线协议）。
实现方按文件认领：

| 域 | 目录 | 关键导出 |
|---|---|---|
| 平台基础 | `core/util/`, `core/config/`, `core/credentials/`, `core/crypto/` | `createPaths`, `createLogger`, `createJsonStore`, `createConfigStore`, `createSecretStore`, `seal/open`, `generateRelayKey` |
| 客户端 | `core/github/`, `core/onedrive/` | `createGithubClient`, `createOAuthClient`, `createGraphClient`, `createLoopbackAuthFlow` |
| 替身部署 | `core/relaydeploy/` | `createTemplateLoader`, `createRelayDeployer` |
| 索引 | `core/objects/` | `createObjectIndex`, `scanWorkspace`, `inspectRepo`, `probeObject` |
| 任务引擎 | `core/tasks/` | `createTaskEngine`, `createTaskStore`, kinds 处理器 |
| 门面 | `core/services/` | `createYichuanService` |
| 主进程 | `main/` | `createWindow`, `createTray`, `createLocalServer`, IPC 注册 |
| 渲染层 | `renderer/` | 屏 1–5 |
| 替身 | `relay/` | 见 OPERATIONS.md |

---

## 6. 测试策略

1. **单测**（`core/__tests__/unit.*.test.ts`）：纯函数、状态推导、错误映射、配置迁移、sealed box 向量、tar、git 检查。
2. **假服务**（`core/testing/fakeGithub.ts` / `fakeGraph.ts`）：本地 `node:http` 模拟 GitHub API 与 Graph。
   - 假 GitHub 的 ref 读取**直接查本地裸库**，因此"远端 ref 是否变了"是真值，不是打桩。
   - 假 Graph 实现上传会话、Range 下载、列目录、删除、配额。
3. **端到端**（`core/__tests__/e2e.push.test.ts` 等）：主进程内核不经 Electron 跑完整链路——
   打包 → 上传（假 Graph）→ dispatch（假 GitHub 本地执行 `node relay/relay/main.mjs`）→ 轮询 run →
   比对裸库 ref → 标记 done。**M4 的验收在无真实凭据下可重复验证。**
4. **构建验收**：`npm run typecheck`、`npm run build`；M0 另跑 `npm run dev` 后用 `/api/ping` 实测。
5. **relay 测试**：`relay/test/*.test.mjs`，用本地裸库 + 假 Graph 跑通四种 kind 与拒绝策略。

---

## 7. 安全清单

- 长期凭据只在 APP：`safeStorage` 加密落盘；渲染层拿不到任何明文（IPC 白名单只回状态）。
- 替身只拿一次性凭据：manifest 里的目标凭据与 OD access token 都是 ChaCha20-Poly1305 密文（D4/D13/D14）。
- YIC_KEY：32 字节，由 APP 生成；写入替身库 secret（libsodium sealed box，P9）；**永不打印**。
- 日志：只记 txn / kind / 字节 / 耗时 / 错误类别（OPERATIONS.md §8）；路径、提交信息、密文都不进 Actions 日志。
- 本地 HTTP：仅回环 + 令牌；无 CORS 放行；写操作要 POST。
- 渲染层：`contextIsolation: true`、`nodeIntegration: false`、CSP 禁止内联脚本。

---

## 8. P1 范围之外（但已留好接缝）

`yic` CLI（P2：消费本机 HTTP API 即可）、并发（引擎已按多任务建模）、多账号（凭据键可加前缀）、
LFS/submodule/partial clone（明确不支持并报错）、通知进阶、深色模式等（GUI.md §10 已明确不做）。
| P46 | API 代理（D109） | 代理三模式存 `config.proxy`；`core/config/proxy.ts` 纯映射到 Chromium `{mode,proxyRules}`，`main/proxy.ts` 用 `session.setProxy` 应用并 `closeAllConnections`；main 把 `net.fetch` 注入 `ServiceDeps.fetch`，再传入 GitHub / Graph / OAuth 客户端，因此只有 API 走代理；git 子进程不注入代理环境变量。manual 不完整时运行时回退 system，保存时校验地址与 1–65535 端口 |
| P47 | 本地库刷新含远端一致性（D110） | `refreshWorkspace` 深度扫描后，对范围内每个 GitHub git 库执行 `probes.probe`（并发 4，跳过无远端/remote:///非 git），每个库完成即 `emit` 带 `badge` 的 `object-updated`；`WorkspaceRefreshResult` 增加 `probed`/`failed`，`ServiceEvent.object-updated` 增加可选 `badge` |
