# 驿传

> 英文标识 `yichuan` · 命令行 `yic`

**面向不稳定网络的 git 传输中继。** 把不可续传的 git 数据流降级成可续传的文件，经 OneDrive 中转，由 GitHub Actions 上的「替身」代为执行真实的 git 操作。

> 用 OneDrive 中转的 GitHub 库管员。

---

## 这是什么

```
本机                                                云
┌─────────────────────────────────────┐
│  GUI ──▶ APP（服务内核 + 本地端口）   │
│         (Electron)                   │
└─────────────────────────────────────┘
        │ 任务包（tar，可续传/校验）
        ▼
   OneDrive AppFolder ──▶ 替身（GitHub Actions，被动执行）──▶ 目标 GitHub 仓库
```

- **P1 已实现**：单仓库、单分支、单任务的 GUI 端到端 **push**；设置（PAT / OneDrive / 替身部署 / 工作目录）；索引、工作目录扫描、探测与状态徽标；对账（启动对账 + 定时巡检 + 手动刷新）；替身自检。
- **同架构已实现、界面已接好**：fetch/pull、snapshot（普通目录覆盖/追加，可在发布时创建目标仓库）、export、clone 的下行应用与任务引擎；多账号、远程库下载文件、显式多选与批量同步/发布/克隆/下载；任务并发（不同库并行、同一库串行，上限可设置）；CLI `yic` 属 P2（本地 HTTP 接口已就绪）。
- **不做**（P1 边界）：LFS、submodule、通知进阶、深色模式。

**功能与操作标准**：[`OPERATIONS.md`](OPERATIONS.md)（库/目录操作、批量操作、任务并发、替身契约）。GUI 只是操作的组织方式，不得改变该文档定义的操作可用性与语义。

设计文档：[DECISIONS](DECISIONS.md)（决策参考） · [DESIGN](DESIGN.md) · [ARCHITECTURE](ARCHITECTURE.md) · [FUNCTIONS](FUNCTIONS.md) · [GUI](GUI.md) · [OPERATIONS](OPERATIONS.md) · [BUILD](BUILD.md)。
实现裁决与模块地图：[IMPLEMENTATION.md](IMPLEMENTATION.md)。验收方式：[ACCEPTANCE.md](ACCEPTANCE.md)。
GitHub 令牌与权限事实：[TOKENS.md](TOKENS.md)。
开发/代理约定（工程约束、命令、门禁）：[AGENTS.md](../AGENTS.md)。

---

## 快速开始（开发）

最简单：双击仓库根目录的 `yichuan.bat`（或命令行运行它）。默认进入 **dev 开发模式**（Vite 热更新 + Electron）。它会：

1. 首次自动 `npm install`（并补下载 Electron 二进制）；
2. 清除可能干扰 GUI 的 `ELECTRON_RUN_AS_NODE` 环境变量；
3. 启动 Vite dev server 与 Electron 窗口（改代码即时生效）。

```powershell
yichuan.bat              # 默认：dev 开发模式（Vite 热更新 + Electron）
yichuan.bat dev          # 同上（显式写法）
yichuan.bat run          # 构建未打包版本并打开 GUI（无安装包、无 asar）
yichuan.bat run --minimized  # 构建 + 最小化到托盘启动
yichuan.bat --minimized  # 等价于 run --minimized（dev 模式无法托盘启动）
yichuan.bat debug        # 构建 + 前台启动（控制台可见主进程日志）
```

等价的纯 npm 流程：

```powershell
cd app
npm install
npm run dev          # 开窗；主进程改动需重启，渲染层热更新
```

首次使用（GUI.md §7：没有向导，全部在 设置 里手工完成）：

1. **设置 → 账号**：填入一份默认 GitHub PAT（默认覆盖全部权限项；权限项明细默认折叠，展开后可对个别项单独补录）。
2. **设置 → OneDrive**：直接点「授权 OneDrive」——安装包内置开发者共享的 client id，普通用户**无需注册 Azure 应用**（与 Joplin/rclone 相同模式）；登录**个人 Microsoft 账号**即可。应用内不提供 client id 填写入口；开发者更换共享应用需改 `app/src/core/config/builtin.ts` 并重新构建，步骤见 [ONEDRIVE_SETUP.md](ONEDRIVE_SETUP.md)。
3. **设置 → 替身**：「部署」→ 建库、注入 workflow、写 `YIC_KEY` secret、自检。
4. **设置 → 工作目录**：选择本地仓库根目录。
5. 侧栏「本地库」右下角「＋ 添加目录」：选择任意本地目录，有 `.git` 自动登记为 git 仓库，没有则登记为普通目录；发布或本地初始化 git 都在详情面板里完成。
6. 发布目录的远端信息写在目录自己的 `.yic/publish`（`remote` / `branch` / `lastUpdate`）；`.yic` 被 git 忽略且不会进入发布快照。
7. 对象详情 →「探测」看状态 →「推」。

## 验证

```powershell
cd app
npm run typecheck    # 主进程 / 内核 / 渲染层
npm test             # 单测 + e2e（假 GitHub/Graph + 真 git + 真 relay，无需凭据与外网）
npm run test:relay   # 替身零依赖测试
npm run build        # 三份构建
npm run dist         # Windows NSIS 安装包（当前机器打包会卡住，见 ACCEPTANCE §4）
```

## 目录

| 路径 | 内容 |
|---|---|
| `app/src/core/` | 服务内核（无 Electron、无运行时 npm 依赖，可 `node --test`） |
| `app/src/main/` | 主进程：窗口、托盘、IPC、safeStorage 适配 |
| `app/src/preload/`, `app/src/shared/` | contextBridge 与 IPC 契约 |
| `app/src/renderer/` | React 界面（本地库 / Github 代码库 / 任务中心 / 设置 + 属性抽屉，只读快照 + 事件） |
| `relay/` | 替身模板（零依赖 ESM JS，整目录注入用户自己的替身库） |
| `app/src/core/testing/` | 假 GitHub / 假 Graph / e2e harness |

## 数据与安全

- 数据默认在 `%APPDATA%/Yichuan`（D90）：`yichuan.db`（SQLite，任务/本地库/远程仓库缓存）、小型 `config.json`、加密 `secrets.json`、`service.json`、日志、`runtime/`。在程序目录手动创建 `data/` 子目录即可切换到便携模式；**默认位置与便携位置之间不会自动复制**。
- 长期凭据只存在 APP：`safeStorage`（Windows DPAPI）加密落盘；渲染层拿不到明文。
- 任务包里的目标凭据与 OD 临时 token 都是 `YIC_KEY` 的 ChaCha20-Poly1305 密文；`YIC_KEY` 只写入替身库 secret 与本地密钥库。
- Actions 日志只允许任务标识、类型、字节数、耗时、错误类别。
- 本地端口只听 `127.0.0.1`，除 `/api/ping` 外要求令牌。

## 许可

仓库内文档与代码为项目规划/实现产物；`relay` 模板零依赖。未指定开源许可前默认私有使用。
