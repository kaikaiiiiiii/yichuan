# AGENTS.md

> 给 AI 编码代理 / 新协作者的入口说明。**规格文档在 [`docs/`](docs/)，不在根目录。**
> **功能与操作的标准是 [`docs/OPERATIONS.md`](docs/OPERATIONS.md)**；本文只约束工程实现。`docs/DECISIONS.md` 是决策讨论记录，可作参考，不是功能标准；发现冲突时以 `OPERATIONS.md` 为准。

## 1. 项目是什么

Yichuan 是一个**面向不稳定网络的 git 传输中继**：把 git 的传输单元换成可续传、可校验的文件（tar 任务包），经 OneDrive AppFolder 中转，由 GitHub Actions 上的「替身」（用户自己的仓库）代为执行 `git push` / `fetch` / `snapshot` / `export`，以及一个通用的 `download`（取回单个 https 文件，D68）。

- 当前版本：P1（GUI 端到端 push + 设置 + 索引/探测 + 对账），并已实现 fetch/pull/snapshot/export 的应用侧链路。
- 形态：Electron APP（GUI + 服务内核 + 本地回环 HTTP）+ 替身模板（`relay/`）。`yic` CLI 属 P2。

## 2. 目录结构（根目录只保留必要文件）

```
.
├── AGENTS.md            本文（根目录唯一文档）
├── package.json         工作区脚本（委托到 app/）
├── .gitignore
├── yichuan.bat           Windows 启动器：构建未打包 GUI / dev / debug
├── docs/                全部规格与说明文档
├── app/                 Electron 应用（见下）
└── relay/               替身模板（零依赖 ESM，整目录注入用户仓库）
```

`app/src/` 分层：

| 目录 | 职责 |
|---|---|
| `core/` | 服务内核：**不 import electron**，只依赖 `node:*` 与自身；可被 `node --test` 直接测试 |
| `core/types.ts` / `protocol.ts` / `ports.ts` | 领域类型、APP↔relay 线协议、外部能力接口（**契约唯一来源**） |
| `core/util/` `config/` `credentials/` `crypto/` | 基础设施：原子 JSON、配置、密钥库、YIC_KEY 密封 |
| `core/github/` `onedrive/` `relaydeploy/` | 外部客户端与替身部署 |
| `core/objects/` `tasks/` `services/` | 索引/探测、任务引擎、`YichuanService` 门面与本地 HTTP |
| `core/testing/` `core/__tests__/` | 假 GitHub / 假 Graph / e2e harness 与测试 |
| `main/` `preload/` `shared/` `renderer/` | Electron 外壳、IPC 契约、React 界面（本地库 / Github 代码库 / 任务中心 / 设置） |

`relay/`：`.github/workflows/yic.yml` + `relay/{main,crypto,od,git,archive,log}.mjs` + `relay/kinds/*` + `relay/test/*`。

## 3. 文档入口

| 文档 | 用途 |
|---|---|
| [`docs/README.md`](docs/README.md) | 项目介绍、快速开始、目录 |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) | 产品决策讨论记录（D1–D90），**参考，不是功能标准** |
| [`docs/DESIGN.md`](docs/DESIGN.md) | 系统结构、数据、流程、失败模式 |
| [`docs/FUNCTIONS.md`](docs/FUNCTIONS.md) | 功能清单（F01–F41）与失败时用户动作 |
| [`docs/GUI.md`](docs/GUI.md) | 界面信息架构、状态词汇（六词）、不变量 |
| [`docs/OPERATIONS.md`](docs/OPERATIONS.md) | **库/目录操作标准**：远程库、本地 repo、普通目录、发布目录、批量操作、任务并发，以及并入的替身契约与错误分类 |
| [`docs/BUILD.md`](docs/BUILD.md) | 技术选型、里程碑 M0–M4、验收 |
| [`docs/IMPLEMENTATION.md`](docs/IMPLEMENTATION.md) | 实现裁决（P1–P36）、模块地图、数据落盘、安全清单 |
| [`docs/ONEDRIVE_SETUP.md`](docs/ONEDRIVE_SETUP.md) | OneDrive 共享应用与授权（普通用户无需注册 Azure） |
| [`docs/TOKENS.md`](docs/TOKENS.md) | GitHub 令牌与权限事实：classic / fine-grained 对照、scope 映射、五个坑 |
| [`docs/ACCEPTANCE.md`](docs/ACCEPTANCE.md) | 验收记录、e2e 矩阵、已知限制 |

**不要**在根目录新增 `.md`；新文档放 `docs/` 并在 `docs/README.md` / 本文补链接。

## 4. 常用命令

在**仓库根目录**（推荐）：

```powershell
npm run dev          # = app 的 electron-vite dev
npm run typecheck
npm test             # 内核单测 + e2e（152 项）
npm run test:relay   # 替身测试（63 项）
npm run build        # 三份构建（out/）
npm run dist         # Windows NSIS 安装包（当前机器打包会卡住；见 docs/ACCEPTANCE.md §4）
```

直接进 app 亦可：`cd app && npm test` 等。首次 `npm install` 在 `app/` 下执行（根目录没有依赖）。

Windows 启动器：

```powershell
.\yichuan.bat              # 构建未打包 GUI 并启动
.\yichuan.bat --minimized  # 托盘启动
.\yichuan.bat debug        # 前台运行（控制台日志）
.\yichuan.bat dev          # 开发模式（Vite HMR）
```

**环境坑**：某些工具（含 DSH）会导出 `ELECTRON_RUN_AS_NODE=1`，此时 Electron 变成纯 Node，GUI 报 `electron.app is undefined`。`yichuan.bat` 已清除；手动跑 `npm run dev` 前确认 `$env:ELECTRON_RUN_AS_NODE = $null`。

## 5. 不可破坏的约束

1. **内核无 Electron**：`app/src/core/**` 不得 import `electron`；外部能力通过 `ports.ts` 注入（safeStorage、openExternal、fetch 客户端等）。这样 `tsconfig.test.json` 才能把内核编译成 CJS 给 `node --test`。
2. **依赖政策**：main/core **不引入运行时 npm 依赖**（Node 内置 + Electron 足够）；renderer 只允许 React 生态；`relay/` 必须**零依赖**（只用 `node:*` + 全局 `fetch`）。
   OneDrive 的共享应用 client id 写死在 `core/config/builtin.ts`，**不提供设置项/环境变量/config 文件覆盖**；更换应用只能改源码并重新构建。
3. **协议单一来源**：manifest/status/包布局/OD 路径在 `core/protocol.ts`；改协议必须同时改 `relay/relay/**` 与两侧测试，并保持端到端 e2e 通过。
4. **凭据只在 APP**：长期凭据仅存 `safeStorage`（密钥库）；manifest 里的目标凭据/OD token 必须是 `YIC_KEY` 的 ChaCha20-Poly1305 密文；**绝不**把明文、token、密文写进日志或渲染层。
5. **日志纪律**：Actions 日志只允许 txn/kind/字节/耗时/错误类别；路径、提交信息、凭据都不进日志。
6. **状态派生**：任务状态不是手写状态机，而是每次从 OD 文件、远端 ref、run 状态重新推导；持久化只存输入与最后快照。所有任务入口立即返回任务标识（不阻塞）。
7. **界面词汇**：六个状态词（一致 / 领先 N / 远端有更新 / 分叉 / 未知 / 同步中），**同步状态没有“取消”**（只有重发/忽略）；唯一例外是任务中心的**草稿任务**（尚未开始执行/派发），可逐个或批量取消（D89），开始执行后仍不可撤销。不设引导流程（D57），未配置就直接报错并指向设置分区。
8. **文档优先级**：`docs/OPERATIONS.md`（功能与操作标准）> `docs/DESIGN.md` / `FUNCTIONS` / `GUI`（结构与展示）> `docs/BUILD.md` 实现细节 > `docs/IMPLEMENTATION.md`（实现裁决）。`docs/DECISIONS.md` 是决策参考，不是标准。GUI 调整不得改变 `OPERATIONS.md` 中的操作可用性与语义；操作变更先改该文档。
9. **持久化**：高增长/高写入数据（任务、本地库对象、远程仓库缓存）存 SQLite `data/yichuan.db`（内置 `node:sqlite`，WAL），小型设置仍用 JSON（`config.json` 必须原子写：`util/json.ts` 按路径串行 + rename 重试）；schema 变更走迁移钩子，不能静默重写未来版本。数据目录是程序目录下 `data/`（开发态 `app/data`）：启动时 `data/` 已存在（含空目录）即按便携模式使用；只有 `data/` 不存在时才从旧 `%APPDATA%/Yichuan` 自动复制。
10. **安全**：本地 HTTP 只监听 `127.0.0.1`，除 `/api/ping` 外必须校验 `x-yichuan-token`；preload 只暴露白名单方法；`contextIsolation: true`、`nodeIntegration: false`。

## 6. 改动流程（提交前门禁）

```powershell
npm run typecheck
npm test
npm run test:relay
npm run build
```

- 触及 `core/types.ts` / `protocol.ts` / `ports.ts` 的改动，先确认 `core/__tests__/` 与 e2e 全部通过，并同步 `docs/IMPLEMENTATION.md`。
- 新增功能：先改 `docs/OPERATIONS.md`（操作/对象/任务定义），再更新 `docs/FUNCTIONS.md` 编号、`docs/GUI.md`（若涉及界面）、`docs/ACCEPTANCE.md` 验证矩阵。
- 用户可见文案用中文；代码注释用英文；不要引入新依赖（`relay/` 尤其禁止）。
- 不要改写 `docs/DECISIONS.md` 的历史决策；新决策追加编号并说明理由。

## 7. 数据位置（运行期）

程序目录下 `data/`：`yichuan.db`（SQLite：任务/本地库对象/远程仓库缓存）、`config.json`（仅小型设置）、`secrets.json`（密文）、`service.json`（本地端口/令牌）、`logs/app.jsonl`、`packages/<txn>/`；Chromium 的 userData 在 `data/runtime/`。启动时 `data/` 已存在（含用户新建的空目录）就按便携模式原样使用；只有 `data/` 不存在才复制旧 `%APPDATA%/Yichuan`（旧目录保留作备份）。测试使用 `os.tmpdir()`，结束后必须清理。

## 8. 代码风格

- TypeScript strict（含 `noUncheckedIndexedAccess`）；相对 import 不带扩展名；main/preload/shared/core 用 `tsconfig.node.json`，renderer 用 `tsconfig.web.json`。
- 错误统一 `YichuanError(class, message, { action, detail })`；用户动作取自错误分类表；不要吞错或返回裸字符串。
- 不要绕过 `YichuanService` 直接让渲染层访问文件/网络：主进程是唯一状态源，渲染层只读快照 + 事件。
- 新增测试优先放进 `core/__tests__/`（命名 `unit.<域>.*.test.ts` / `e2e.<场景>.test.ts`），测试替身在 `core/testing/`。

---

有疑问优先读 [`docs/OPERATIONS.md`](docs/OPERATIONS.md) 与 [`docs/IMPLEMENTATION.md`](docs/IMPLEMENTATION.md)；仍未覆盖时，**先在 `OPERATIONS.md` 记录操作定义，再实现**。
