# 构建计划 v0.1（P1）

> 本文定义**实现阶段的技术选型、仓库结构、里程碑与验收标准**。
> 前提：先做 APP，能用了再谈实测与优化（D61）。P1 的唯一目标——**以用户视角把一个真实仓库推上去**。
>
> **状态更新（2026-11-22）**：实现已超出下方初始边界——fetch/pull、snapshot、export、clone 均已落地；本地库与 Github 代码库分开；添加目录按 `.git` 自动识别，发布目标移到详情面板（D62 / P24）；relay workflow 使用 `actions/checkout@v5`。

---

## 0. P1 的边界

| 做 | 不做 |
|---|---|
| GUI 触发的 push / fetch / pull / snapshot / export | 命令行 `yic`（推迟到 P2） |
| 设置面板（PAT / OD / 替身 / 工作目录 / Github 缓存） | LFS、submodule |
| 索引、首屏、探测、对账、远端仓库浏览 | 并发、多账号、通知进阶、深色模式 |
| 单仓库、单分支、单任务（v1） | 安装包（当前打包受阻，见 ACCEPTANCE §4） |

---

## 1. 技术栈

| 部分 | 选择 | 理由 |
|---|---|---|
| 应用外壳 | **Electron** | 需要 installer + 常驻托盘 + 本地端口 |
| 语言 | **TypeScript** | 服务内核的状态机多，类型能省掉一类调试 |
| 构建 | **electron-vite** | 主进程 / 预加载 / 渲染层三份构建开箱即用 |
| 打包 | **electron-builder**（NSIS） | Windows installer 首选 |
| 渲染层 | **React** | 侧栏 + 主屏的结构用组件模型最直接 |
| 状态 | 主进程是唯一状态源，渲染层只读快照 + IPC 事件 | 不引状态库，避免双份真相 |
| 持久化 | SQLite（默认 `%APPDATA%/Yichuan/yichuan.db`，可选便携 `<程序>/data/`）+ 小型 JSON | 任务/对象/远程缓存量大，SQLite 按行写入；`node:sqlite` 内置，无额外依赖 |
| 凭据 | **Electron `safeStorage`**（Windows 下即 DPAPI） | 内置，不需要 keytar |
| 本地端口 | `node:http` | 只有几条路由，不值得引框架 |
| GitHub API | 手写 `fetch` 封装 | 十来个接口，不引 octokit |
| OneDrive | 手写 Graph 客户端（上传会话 + 区间下载） | D12：替身不依赖 rclone；APP 用同一套 |
| 替身 | **纯 ESM JS，零依赖** | 无构建步骤，`node relay/main.mjs` 直接跑 |

**依赖政策**：主进程与内核**不引入运行时依赖**（Electron 自带的 Node 内置模块足够）。渲染层允许 React 生态。少一个包少一个投毒面——替身尤其如此，它跑在别人看不见的地方。

---

## 2. 仓库结构

```
Yichuan/
├── AGENTS.md                     工程约定
├── docs/                         DECISIONS / DESIGN / FUNCTIONS / GUI / OPERATIONS / BUILD / IMPLEMENTATION / ACCEPTANCE
│
├── app/                          Electron 应用
│   ├── package.json
│   ├── electron.vite.config.ts
│   └── src/
│       ├── main/                 主进程：窗口、托盘、生命周期、IPC
│       │   ├── index.ts
│       │   ├── tray.ts
│       │   └── ipc.ts
│       ├── core/                 服务内核（不依赖 Electron，可单独测试）
│       │   ├── config/           设置与索引的读写
│       │   ├── credentials/      safeStorage 封装
│       │   ├── github/           API 客户端（含 dispatch、run 查询、仓库列表）
│       │   ├── onedrive/         Graph 客户端（上传会话、下载、列目录）
│       │   ├── relaydeploy/      替身部署与自检
│       │   ├── objects/          对象索引（git 仓库 / 普通目录）
│       │   ├── tasks/            任务引擎：打包 → 上传 → dispatch → 轮询 → 对账
│       │   │   └── kinds/        APP 侧的四种任务处理
│       │   └── services/         YichuanService（唯一状态源）+ 本地 HTTP server
│       ├── preload/              IPC 桥
│       ├── shared/               IPC 契约
│       └── renderer/             React 界面（本地库 / Github 代码库 / 任务中心 / 设置）
│           ├── screens/
│           └── components/
│
└── relay/                        替身模板（整目录推到用户的替身库）
    ├── .github/workflows/yic.yml
    └── relay/
        ├── main.mjs
        ├── crypto.mjs
        ├── od.mjs
        ├── git.mjs
        └── kinds/
            ├── doctor.mjs        ← P1 只需要自检
            ├── push.mjs
            ├── fetch.mjs
            ├── snapshot.mjs
            └── export.mjs
```

**为什么 `core/` 不依赖 Electron**：内核可以在 Node 里直接跑单测，不需要起窗口。GUI 只是一个视图。

---

## 3. 里程碑

每个里程碑都能独立运行、独立验证。

### M0 · 骨架

| 任务 | 验收 |
|---|---|
| electron-vite 工程初始化，主进程起窗口 | `npm run dev` 能开窗 |
| 托盘图标 + 关闭到托盘 + 单实例锁 | 关窗后进程仍在，托盘可唤回 |
| 本地 HTTP 服务，`GET /api/ping` | `curl 127.0.0.1:<port>/api/ping` 返回版本 JSON |
| 渲染层：侧栏 + 主区的空布局 | 界面骨架可见 |

### M1 · 设置与凭据

| 任务 | 验收 |
|---|---|
| 配置读写（默认 `%APPDATA%/Yichuan/config.json`，或便携 `data/config.json`） | 重启后设置仍在 |
| 凭据加解密（safeStorage） | 配置文件里看不到明文 |
| 录入 PAT + 逐项权限检查 | 设置页逐项显示"已覆盖 / 缺失" |
| OD OAuth（回环）+ 保存 refresh token | 显示已授权账号 |

### M2 · 替身部署

| 任务 | 验收 |
|---|---|
| `relay/` 模板：workflow + `main.mjs` + `kinds/doctor` | 能手工 dispatch 跑通 |
| 部署四步：建库 → 上传 → 写 secret → 自检 | 自己账号下出现替身库 |
| 自检结果显示在设置里 | 显示"正常 / 版本号" |

### M3 · 索引与首屏

| 任务 | 验收 |
|---|---|
| 对象索引读写 | 重启后列表仍在 |
| 添加目录（自动识别 `.git`） | 含 `.git` 的目录成为 git 仓库，普通目录成为可发布对象 |
| 工作目录扫描（遇 `.git` 剪枝） | 扫出候选目录 |
| 探测（API 读 refs）+ 状态徽标 | 显示"领先 1 / 远端有更新 / 未知" |

### M4 · 端到端 push ★

| 任务 | 验收 |
|---|---|
| 生成区间 bundle（`base..HEAD`） | 本地得到 bundle 文件 |
| 打包 tar + 上传（Graph 上传会话） | OD 上能看到 `in/<txn>.tar` |
| `workflow_dispatch` 触发，拿到 `workflow_run_id` | 返回里含 run id |
| 替身：取包 → 浅取基点 → 应用 → `--force-with-lease` 推送 | run 结论为 success |
| APP 轮询 run + 比对远端 ref → 判定完成 | 界面显示"已推送" |
| 远端基点更新 | 下次推送的 base 正确 |

**M4 是产品成立的时刻。** 走到这里，剩下的一切都是在这个闭环上加功能。

---

## 4. 已知风险

| # | 风险 | 处置 |
|---|---|---|
| 1 | OD 上传/下载吞吐未知 | 先按上传会话实现；真实使用后再调分块大小 |
| 2 | `workflow_dispatch` 返回 run id 依赖 API 版本头 | M2 时先手动验证一次 |
| 3 | **Windows 上 `yic` 没有 stdout**（GUI 子系统程序） | P2 再解决；P1 不出 `yic`，全部走 GUI |
| 4 | 区间 bundle 需要基点，`depth` 浅取未验证 | 先实现；失败时降级为全量 clone |
| 5 | electron-builder 在当前 Windows 打包卡住 | 暂不产出安装包，用 `yichuan.bat run` 运行未打包版本；后续单独排查 |

第 3 条是推迟 `yic` 的真正原因：Electron 是 GUI 子系统，从 cmd 启动拿不到 stdout。要么给 `yic` 单独做一个可执行文件，要么想办法 attach 控制台——这本身是 P2 的一个设计题，不该拖进 P1。

---

## 5. 开发环境

| 项 | 值 |
|---|---|
| 包管理 | **npm**（Node 自带，无需额外安装） |
| Node | 用 Electron 自带的运行时；CI/构建时用 LTS |
| 平台 | Windows 优先（目标用户），macOS 之后再看 |
| 本地调试 | `npm run dev`（渲染层热更新）；主进程改动需重启 |

---

## 6. 已定

| 项 | 结论 |
|---|---|
| 渲染层 | **React** |
| 动工时机 | **暂不开始**——设计阶段继续，代码未写 |

`app/` 与 `relay/` 目录目前都还不存在。本文是开工时的蓝图，不是已完成的事实。
