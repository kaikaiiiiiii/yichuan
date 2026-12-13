# 验收记录与操作手册（P1）

> 对应 `BUILD.md` §3 的里程碑。每个里程碑都给出**可重复执行的验证方式**；凡是需要真实凭据的步骤单独标注。
> 无凭据环境下可验证到 M4 的**逻辑闭环**（本地假 GitHub/假 Graph + 真 git + 真 relay），见 §3。
> **注**：产品已从 Bighub 定名为「驿传」（D63）。下列历史记录中的仓库名 `kaikaiiiiiii/bighub-relay` 与 run 链接保持原样——那是改名前的真实部署，不改写成新名字，以免记录失真。

---

## 0. 一键验证

```powershell
cd app
npm run typecheck          # 主进程 + 内核 + 渲染层类型检查
npm run test               # 内核单测 + 端到端（node --test）
npm run test:relay         # 替身（零依赖）测试
npm run build              # electron-vite 三份构建（main/preload/renderer）
```

构建产物：`app/out/main/index.js`、`app/out/preload/index.js`、`app/out/renderer/index.html`。
安装包：`cd app && npm run dist`（electron-builder NSIS，输出 `app/release/`）。**当前机器打包会卡住，暂无可用安装包**；日常开发用 `yichuan.bat`（默认 dev），运行未打包版本用 `yichuan.bat run`。

---

## 1. 里程碑验收

### M0 · 骨架

| 验收项 | 验证方式 | 状态 |
|---|---|---|
| electron-vite 工程，`npm run dev` 开窗 | 运行 `npm run dev`；看到侧栏 + 主区布局 | 已验证（dev 实机运行；生产构建与打包产物另测） |
| 托盘 + 关闭到托盘 + 单实例锁 | 关窗后进程仍在；托盘菜单可唤回；二次启动不产生第二个实例 | 已验证（实机：关闭到托盘后进程常驻；第二实例 exit 0 且首实例存活） |
| 本地 HTTP 服务 `GET /api/ping` | 打包产物以 `--minimized` 启动后读取当前数据目录（默认 `%APPDATA%/Yichuan`，便携时 `<程序>/data`）的 `service.json` port/token：<br>`curl -H "x-yichuan-token: <token>" http://127.0.0.1:<port>/api/ping`<br>返回 `{"name":"yichuan","version":"0.1.0",...}` | 历史已验证（当时有打包产物；当前安装包不可用，见 §4；未打包版本同样可用） |
| 渲染层侧栏 + 主区空布局 | 界面骨架可见 | 已验证（gui-dev 逐屏截图核验；最新构建 main 333 kB / preload 1.8 kB / renderer 811 kB JS + 58 kB CSS） |

### M1 · 设置与凭据

| 验收项 | 验证方式 | 状态 |
|---|---|---|
| 配置读写（当前数据目录 `config.json`） | 改设置 → 重启 APP → 设置仍在；`unit.platform.config` 覆盖原子写/损坏回退 | 自动 |
| 凭据加解密（safeStorage） | `secrets.json` 里只有 base64 密文，无明文 PAT；`unit.platform.secretStore` | 自动 + 人工检查文件 |
| PAT 录入 + 逐项权限检查 | 设置 → 账号 → 输入一份默认 PAT → 权限项明细（默认折叠，可展开）逐项显示 已覆盖 / 未验证 / 缺失；`unit.platform.patManager` | 自动（假 GitHub，9 项逐项判断；默认单 PAT 写入全部项，单项补录只覆盖该项）+ 界面已截图核验；真实 PAT 待人工 |
| OD OAuth（回环）+ 保存 refresh token | 设置 → OneDrive → 授权（内置开发者共享 client id；普通用户无需 Azure）→ 浏览器回环 → 显示账号；`unit.platform.oauth/loopback` | 自动（假 token 端点 + 回环流程）；真实授权按 [ONEDRIVE_SETUP.md](ONEDRIVE_SETUP.md) 人工验收 |

> 真 OAuth 使用内置的共享应用 client id（源码 `app/src/core/config/builtin.ts`，**应用内不可修改**）；开发者更换应用时改源码并重新构建。重定向 URI 固定为 `http://localhost:<随机端口>/callback`，Azure 注册里填 `http://localhost/callback`。

### M2 · 替身部署

| 验收项 | 验证方式 | 状态 |
|---|---|---|
| relay 模板（workflow + main + kinds/doctor） | `npm run test:relay` | 已验证（60/60） |
| 四步部署：建库 → 上传 → 写 secret → 自检 | `unit.platform.relaydeploy`（假 GitHub）+ `e2e.doctor.test`（本机真 relay）+ 真实账号 | **已验证**：`kaikaiiiiiii/bighub-relay`（master，commit `5b8ae3d`）部署/升级成功 |
| 自检结果显示在设置里 | 设置 → 替身 → 最近自检（时间/版本/结论） | **已验证**：真实 run [45017160326](https://github.com/kaikaiiiiiii/bighub-relay/actions/runs/45017160326) `conclusion=success`，annotations 为空（`actions/checkout@v5`） |

> 真部署需要：PAT 具备建库/写替身库/写 secret/Actions 权限（设置页逐项提示）；OD 已授权。部署完成后 APP 自动发一次 `doctor` 自检。

### M3 · 索引与首屏

| 验收项 | 验证方式 | 状态 |
|---|---|---|
| 对象索引读写（`yichuan.db` 的 `objects` 表） | 添加目录 → 重启 → 列表仍在；`unit.engine.store` | 已验证（单测；SQLite 按行写入 + 旧 JSON 迁移） |
| 添加本地仓库 | 本地库右下角「＋ 添加目录」→ 选择含 `.git` 的目录 → 自动按 git 仓库出现；`e2e.push` 前置步骤 | 已验证（gui-dev 实机 addDirectory；e2e 覆盖） |
| 添加目录自动识别 `.git` | 添加对话框只填路径：普通目录 → 无 target；含 `.git` → git 仓库；详情里可 `git init` 转为 repo | 已验证（`e2e.publish` add-directory 测试 + 真实临时目录 UI 添加/初始化） |
| 目录属性重建 | 删除 `.git` 后手动刷新（深度扫描）：对象从 repo 变为普通目录；索引里的 `kind/name/target/remote` 是缓存（D105），由深度扫描重写 | 已验证（e2e metadata 测试 + UI 卡片变为「普通目录」） |
| 发布目标 `.yic/publish` | 已有发布目标迁移到目录内 `.yic/publish`；文件为 `remote/branch/lastUpdate` 三行文本；`.yic/.gitignore` 为 `*`；snapshot 不含 `.yic` | 已验证（真实 `D:\Coding\test` 迁移 + e2e） |
| 本地库卡片网格 + 属性抽屉 | 左侧「本地库」→ 圆角卡片网格（名称大字、图标+远端小字、多个 remote 显示“多个远端”）；点击卡片 → 右侧抽屉；`Esc` / `×` 关闭；≤1080px 覆盖式 | 已验证（1440/2560 截图 + CDP 交互：选择、关闭、切换任务中心/设置；检测到 booklet/Yichuan 的多个 remote） |
| Github 代码库缓存 + 每日自动更新 | 左侧「Github 代码库」→ 首次无缓存显示获取入口 → 刷新 icon 拉取 34 个仓库 → 重启后直接显示缓存；设置勾选每日自动更新；点击仓库打开属性抽屉删除远端仓库 | 已验证（真实 PAT 拉取 34 个仓库并写入 config；刷新/缓存/详情抽屉截图；删除按钮确认文字校验） |
| 远端仓库抽屉操作 | 打开远端仓库属性抽屉；右键或点「⋯」出现「拉取到本地…」「查看远程所有分支…」，与卡片右键菜单一致 | 已验证（CDP 打开抽屉、菜单与定位检查） |
| 本地远端列表 + 双向跳转 | 本地库 miscJar 详情显示全部 remote URL；出现「跳到远端」→ GitHub MiscJar 详情出现「跳到本地」→ 跳回本地；Yichuan 多 remote 列表完整 | 已验证（真实本机对象；CDP 往返切换、remote 行数/URL 检查） |
| 工作目录自动扫描（D87/D88） | 启动与每 30 秒自动扫描一级子目录；`e2e.workspaceScan` + `unit.engine.scanner` | 已验证（启动自动登记普通/发布目录、`isNew` 持久化、点击清除；运行中新目录自动加入） |
| 探测 + 状态徽标 | 对象详情 →「探测」→ 分支表出现 一致/领先 N/远端有更新/未知；`unit.engine.badge/probe` | 已验证（e2e.push probe ahead=1；e2e.fetch behind/remoteUpdate；单测六词映射） |

### M4 · 端到端 push ★

| 验收项 | 验证方式 | 状态 |
|---|---|---|
| 生成区间 bundle（base..HEAD） | `e2e.push.test`：任务目录内出现 `payload/bundle.bundle`，可被 `git bundle verify` | 已验证（自动） |
| 打包 tar + 上传（Graph 上传会话） | `e2e.push.test`：假 Graph 收到 `in/<txn>.tar`，分块上传 + sha256 一致（`unit.platform.graph`） | 已验证（自动） |
| `workflow_dispatch` + 拿 run id | `e2e.push.test`：假 GitHub 收到 dispatch，任务记录 runId/runUrl 落库 | 已验证（自动） |
| 替身取包 → 浅取基点 → 应用 → `--force-with-lease` 推送 | `e2e.push.test`：真 relay 子进程把裸库 main 推到本地 HEAD；`test:relay` 单独覆盖 push kind | 已验证（自动，60/60 relay tests） |
| APP 轮询 run + 比对远端 ref → 判定完成 | `e2e.push.test`：任务 state=done、object.bases 更新、OD 包清理 | 已验证（自动） |
| 远端基点更新 | 二次 push 预检命中 equal → 任务直接 done，不发 dispatch | 已验证（自动） |

**真实凭据下的最终验收（人工）**：新建一个真实 GitHub 仓库（可公开），在本地 `git commit` 后：
1. 设置里填 PAT（推送/派发/配密/建库） → 全部已覆盖；
2. OneDrive 授权；
3. 设置 → 替身 → 部署 → 最近自检 正常；
4. 添加本地目录（含 `.git`，会自动识别为仓库）→ 探测（显示 领先 1）→ 推；
5. 任务中心出现 → 上传 → 排队 → 执行 → 已推送；
6. 打开 GitHub 仓库确认提交存在；APP 中对象状态变为 一致。
> 这一步依赖真实网络与凭据，交付环境无法自动执行；其余链路已由 e2e 覆盖。

---

## 2. 与文档的偏离（实现说明，详见 IMPLEMENTATION.md §4）

- 包格式统一 `tar`（文档允许 zip 不一致时改 tar；两侧系统 tar 行为一致）。
- 下行一次只写一个结果包（status.json 在包内），不设 `status/` 目录；上行不写 OD（D60）。
- 本地 HTTP 归核心服务所有（`core/services/httpServer.ts`），main 只做生命周期。
- `GET /api/ping` 作为健康检查不要求令牌；其余需要令牌。
- 目标凭据/Task 包哈希等协议细节以实现说明为准。

---

## 3. e2e 覆盖矩阵

| 场景 | 测试文件 | 断言 |
|---|---|---|
| push 全链路 | `e2e.push.test.ts` | bare ref 前进、run success、OD in 包删除、bases 更新 |
| 非当前分支 push | `e2e.push.test.ts` | 目标分支 SHA 正确、远端目标 ref 前进、当前分支不动 |
| push 预检（已一致/分叉） | `e2e.push.test.ts` | 不产生 run/包；分叉报 `diverged` 且提示先拉取 |
| fetch/pull | `e2e.fetch.test.ts` | tracking ref 更新、当前分支 merge、out 包清理 |
| snapshot 发布（mirror/overlay、确定性提交） | `e2e.publish.test.ts` | 目标树一致；同内容两次同 SHA |
| 添加目录 / 后配发布目标 | `e2e.publish.test.ts` | `.git` 自动识别 kind；`initLocalGit` 转 repo；`publishDirectory` 写 `.yic/publish` 并入队 snapshot |
| 目录属性归目录 | `e2e.publish.test.ts` / `unit.engine.publishFile.test.ts` | `.git` 删除后 kind=dir；索引 schema 2 不含目录属性；`.yic/publish` 文本 round-trip |
| doctor 自检 | `e2e.doctor.test.ts` | 结果包 status ok、relay 版本/schema 写回、selfcheck ok |

---

## 4. 已知限制（P1 不移交）

- 真实 GitHub `workflow_dispatch` 的 run id 返回依赖 API/服务端行为；无返回时 APP 用「时间窗 + 未认领 run」兜底匹配（BUILD 风险 #2）。
- 真实 OD 吞吐/配额、Actions 排队延迟未做实测（D61：先做 APP）。
- 首次全量 clone 未做体积预警（U11）。
- `yic` CLI 属 P2（本地 HTTP 契约已就绪）。
- **安装包当前不可用**：`npm run dist` 在本机 electron-builder 打包阶段卡住；`app/release/` 已清理，目前通过 `yichuan.bat run` 运行未打包版本。
- 仅 Windows 目标。

---

## 5. 交付验证记录（最新 2026-12-13）

| 验证 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `cd app && npm run typecheck` | **0 错误**（node + web 两套 tsconfig） |
| 内核单测 + 端到端 | `cd app && npm test` | **166 tests / 166 pass / 0 fail**（含真 relay 子进程 + 真 git 裸库 + 假 GitHub/Graph） |
| 替身测试 | `cd app && npm run test:relay` | **64 tests / 64 pass / 0 fail**（零依赖 node:test） |
| 构建 | `cd app && npm run build` | main 332.89 kB / preload 1.82 kB / renderer 811.30 kB JS + 58.34 kB CSS，全部成功 |
| 安装包 | `cd app && npm run dist` | **未产出**：electron-builder 打包阶段在本机卡住；`app/release/` 已清理 |
| 未打包运行 | `electron .`（或 `yichuan.bat run`） | 进程常驻；`/api/ping` 返回版本；GUI 已重启到最新构建 |
| 单实例锁 | 启动第二个实例 | 第二实例 0 退出，首实例存活 |
| 稳定性复跑 | e2e 全套 ×3、publish×10 | 全绿（Windows 并发原子写 EPERM 已回归覆盖） |
| 清理 | 验证后删除临时目录 | 无残留测试对象/临时目录 |

> 历史记录：2026-11-20 曾用 electron-builder 产出 NSIS 安装包并通过打包产物 ping 验证；该产物已随 `app/release/` 清理，当前交付方式为 `yichuan.bat run`（默认的 `yichuan.bat` 是 dev 模式）。

| 多账号（D66） | 侧栏 `Github` 为分组标题 + 每账号一行；设置页顶部标签页可切换 / 改名 / `+` | `unit.engine.accounts`（5 项：新增/切换/改名/移除/未知 id）+ `unit.platform.accountsMigration`（3 项：旧凭据迁移） | **已实测**（2026-11-24，真实数据）：迁移后 `github.acc-legacy.pat.*` 共 9 项、`relay.acc-legacy.yicKey` 就位；CDP 读到侧栏 `Github / kaikaiiiiiii`，标签页 `GitHub 账号：kaikaiiiiiii · 凭据：默认 PAT（全部权限项） · 上次检查：刚刚`；改名后侧栏与标签页同步为「主力号」，清空后回退登录名 |
| 空仓库首推（409） | 新建的 `<login>/yichuan-relay` 在**零提交**状态下部署不应失败 | `unit.platform.github`：`empty repo answers 409 on ref reads`、`replace mode sends no base_tree` | **已实测**（2026-11-24）：k6i 账号部署成功，`k6i/yichuan-relay` 版本 1、自检通过（19 ms）。修复点：Git Data API 在空库上连 blob 都返回 409，改用 Contents API 建第一个提交（`.yichuan-bootstrap`），随后被 `replace` 整树覆盖掉 |

---

## 6. 真实 PAT / OneDrive / GitHub 联测（2026-11-25）

使用真实 PAT、真实 OneDrive 与 `kaikaiiiiiii/test.git` 做端到端测试；测试后远端只保留 `master`，本地 `D:\Coding\test` 保留为普通发布目录（`.yic/publish` 存在，无 `.git`）。

| 场景 | 操作 | 结果 |
|---|---|---|
| 发布 · 首次创建 | 用真实 PAT 删除 `kaikaiiiiiii/test`；本地 `D:\Coding\test` 只留文件和 `.yic/publish`，无 `.git`；发布时填远端 URL + `master` + 创建仓库 | 任务 `20261125T123052-68ba9c` done；远端重建为 public；快照包含 `index.html`、`assets/app.js`，**不含 `.yic`**；本地 `.yic/publish` 写入 `lastUpdate` |
| 发布 · 覆盖更新 | 修改 `index.html`、新增 `new.txt`、删除 `assets/app.js`，再次 mirror 发布 | 任务 `20261125T124004-c051c6` done；远端 `master` SHA 从 `a9985914…` 变为 `d30a3d65…`；经 relay 重新 clone 验证远端只剩 `index.html`、`new.txt`，被删文件消失，`.yic` 未泄漏 |
| 分支 · 非当前分支首推 | relay clone 到临时仓库；在 `feature` 提交后切回 `master`，再推 `feature` | 任务 `20261125T123725-6e0cc1` done；远端 `feature` 等于本地 `f761fd4a…`，`master` 保持 `a9985914…` 未移动 |
| 同步 · 异名映射 + 非当前分支 | 本地 `mapped` 映射到 `origin/feature`（`branch.mapped.merge=refs/heads/feature`），当前分支为 `master`，执行 sync | 任务 `20261125T123759-a5557e` 为 `push`，目标 `refs/heads/feature`、本地 ref `mapped`；done 后远端 `feature` 变为 `29f7c2d4…`，`master` 未动 |
| 同步 · 拉取快进 | 本地 `feature` 落后远端一个提交，检出 `feature` 后执行 sync | 任务 `20261125T123843-e3335f` 为 `fetch`，done 后本地与远端 `feature` 均为 `29f7c2d4…`，note「已快进到远端最新」 |
| `.git` 删除 | 删除临时 clone 的 `.git`，等待 watcher | 对象从 `kind=repo` 变为 `kind=dir`，`remote=null`；删除对象与目录成功 |
| `.yic` 重新登记 | 移除本地测试对象后重新 `addDirectory(D:\Coding\test)` | 新对象 `kind=dir`，从 `.yic/publish` 恢复 target `kaikaiiiiiii/test`、`refs/heads/master`，`bases` 为空 |
| PAT · 权限不足 | 切到 k6i 账号，用其 PAT 删除 `kaikaiiiiiii/test` | 返回 `auth` / HTTP 403「Must have admin rights to Repository」；远端未被删除；切回 `kaikaiiiiiii` 正常 |
| PAT · 无效 | 新建临时账号，提交伪造 PAT | 返回 `auth`「PAT 无效或已过期」；账号 `hasPat=false`，未写入凭据；删除临时账号后恢复 |
| PAT · 缺失 | 临时空账号下对发布目录发起 publish | 返回 `not_configured`「尚未配置发布目录…missing: repo.push」，未创建任务 |
| 分支 · 远端删除 | 对临时 clone 对象删除远端 `feature` 分支 | GitHub API 成功；远端分支列表只剩 `master` |
| 传输路径 · 非 GitHub 回退 | 仓库 origin 指向本地裸库、另加 GitHub remote；保存独立 relay 后同步 `master`（upstream=origin） | 生成 `fetch`+`push` 两个 **git** 任务并 done；本地裸库 `master` 与工作区一致；独立设置可正常保存/切回 |
| 传输路径 · GitHub 非默认 remote | 同一仓库把 `gh-route-live-test` 映射到非默认 GitHub remote，保存 relay 后只同步该分支 | 生成一个 **relay push** 任务并 done；GitHub 远端分支 SHA 与本地一致；随后删除远端测试分支 |
| 传输路径 · Bighub UI | 抽屉里切换「使用全局」→「独立设置」→ relay / git；检查红字提示和顶部横幅 | 切换与保存均成功；选项不再置灰；非 GitHub remote 提示为红色 `form-error`；全程无顶部 error banner |

回归结果：`npm run typecheck` 通过；`npm test` **166/166**；`npm run test:relay` **64/64**。测试产生的临时对象、`D:\Coding\test-branch`、`D:\Coding\test-verify`、本地传输测试仓库/裸库均已清理。

## 7. 多选与批量操作验收（D81）

| 场景 | 操作 | 结果 |
|---|---|---|
| 显式多选 | 本地库/Github 代码库点「批量操作」；每张卡片出现灰圈；点击整卡切换选择 | 选中变绿圈对钩；工具栏显示「退出批量操作（N）」；单库抽屉收起，出现批量操作抽屉；取消最后一个选择后抽屉收起 |
| 筛选感知全选/全不选 | 先选 Bighub，再搜索 `test`，右键「全选」，再「全不选」，清空搜索 | 全选后共 2 个选中（含被隐藏的 Bighub）；全不选只清掉当前筛选的 test，Bighub 仍保留 |
| 右键菜单隔离 | 多选模式下右键任意卡片 | 菜单只有「全选 / 全不选」，不出现单库菜单 |
| 批量同步跳过 | 只选普通目录 `test`，点「同步当前分支」 | 结果「已创建 0 个任务，跳过 1 个」；任务中心新增「已跳过」分组，记录原因「不是 git 仓库」及 `batchId` |
| 批量发布 · 已有 `.yic` | 只选发布目录 `test`，选账号 kaikaiiiiiii、分支 main，点「发布」 | 生成 overlay snapshot 任务，`batchId`/`accountId` 写入任务；任务 done，note「内容未变化，远端已是最新」 |
| 远程批量 Clone 跳过 | 选中 `bighub`（本地 `D:\Coding\Bighub` 已存在），点「Clone 到本地」 | 跳过 1 项；任务中心记录 `fetch` 跳过任务及原因「本地已有同名目录」 |
| 远程批量下载跳过 | 同一选择，在共享根目录下把下载分支改为 `gh-pages` 后点「下载分支文件到本地」 | 跳过 1 项；任务中心记录 `export` 跳过任务及同一原因，任务 target 为 `refs/heads/gh-pages` |
| 远程批量下载指定分支 | 选中 `luming`（远端有 `gh-pages`），共享根目录设为临时目录，下载分支填 `gh-pages` | export 任务 done，任务 target 为 `refs/heads/gh-pages`；落地目录 `.yic/publish` 记录 `branch: gh-pages`，验证后清理临时目录与对象 |
| 自动化覆盖 | `e2e.batch.test.ts` | 批量同步（跳过普通目录 + 排队 git 任务）、批量发布（overlay + 普通目录远端已存在跳过）、clone/download 已存在目录跳过，全部通过 |
| 本地库刷新 | 删除一个已登记目录后点本地库刷新按钮 | 条目从列表移除并 toast 数量；存在目录与 `remote://` 登记项保留；不重新扫描工作目录 |

## 8. 任务并发验收（D83）

| 场景 | 操作 | 结果 |
|---|---|---|
| 设置项 | 设置 → 任务并发，默认值 | 显示 10；保存 1–100 的整数成功；0/101 被拒绝并提示 |
| 全局上限 | 两个不同对象各排一个阻塞任务，上限 2 | 同时最多 2 个任务推进，不会出现第 3 个；上限为 1 时完全串行 |
| 同库串行 | 同一对象连续排 3 个任务 | 任一时刻该对象最多 1 个任务；完成顺序与入队顺序一致 |
| 条件 FIFO | 对象 A 的任务 1 在跑，排入 A 的任务 2、对象 B 的任务 1 | B 的任务先推进；A 的任务 2 等 A1 完成后才推进，不被其他对象阻塞 |
| 批量下载 | 多个远程库同时下载 | 先完成全部预检并同时入队 export 任务，由引擎并发槽位执行，而不是逐个等待 |
| 自动化覆盖 | `unit.engine.tasks.test.ts` 的 D83 用例 + config 校验 | 上限 2 达到且不超；同对象最大并发 1；条件 FIFO 顺序通过；`npm test` 154/153 |

## 9. 远端仓库分支展开（D84）

| 场景 | 操作 | 结果 |
|---|---|---|
| 首次展开 | 打开有分支的远端仓库详情，点「展开所有远程分支」 | 进入展开态，请求 API；无缓存时显示读取提示，完成后显示分支列表和缓存时间 |
| 缓存即时展示 | 关闭其他仓库再打开同一仓库，点展开 | 旧分支列表立即出现，按钮旁出现小型 loading；API 返回后更新列表和缓存时间，列表不闪空 |
| 列表一致性 | 对比详情展开列表与「查看远程所有分支」 | 使用同一分支数据语义：默认分支在前、带 sha、默认标记 |
| 刷新仓库列表不丢缓存 | 展开分支后刷新远端仓库列表，再打开详情展开 | 已缓存的分支仍在；分支缓存按 `owner/repo` 保留 |
| 失败 | 模拟 API 失败 | 旧缓存列表保留，loading 消失，错误走全局横幅；不删除已有分支缓存 |

## 10. 替身部署后台异步（D85）

| 场景 | 操作 | 结果 |
|---|---|---|
| 后台开始 | 设置 → 替身 → 部署 | 按钮立即变「部署中…」；出现五段进度条（准备/仓库/模板/密钥/自检）；不阻塞设置页 |
| 切换账号 | 部署进行中切到另一个账号 tab | 切换成功；原账号 job 继续推进；原账号 tab 显示「部署中」；切回后进度条仍在 |
| 完成 | 等待部署结束 | 进度条全部变绿，显示耗时和「替身已就绪：owner/repo」；按钮恢复 |
| 失败 | 模拟缺权限/API 失败 | 当前段变红，显示错误文案，job 标记 failed；按钮恢复，可重试 |
| 并发限制 | 同一账号连续点部署 | 第二个请求被拒绝并提示「该账号正在部署替身」；另一个账号可独立部署 |
| 账号隔离 | 部署 job 发起后切换账号 | job 的 `accountId` 不变，自检任务与 `updateAccount` 都作用于发起账号 |

## 11. 工作目录自动扫描（D87/D88）

| 场景 | 操作 | 结果 |
|---|---|---|
| 启动全量 | 工作目录下准备 git 仓库、发布目录、普通目录各一个，启动 APP | 三类目录都自动出现在本地库，分别识别为 git 仓库 / 发布目录 / 普通目录 |
| 运行中新增 | APP 运行中在工作目录新建一个文件夹并等待 ≤30 秒 | 新目录自动加入本地库，无需点击任何扫描按钮 |
| 不递归 | 普通目录内再放一个 `.git` 子目录 | 只扫描一级子目录，不把嵌套目录登记为独立对象 |
| 跳过系统/隐藏目录 | 增加 `.hidden`、`node_modules` | 不自动加入 |
| 新增标记 | 等待自动新增目录出现 | 卡片在现有状态 badge 左侧显示「新增」；`yichuan.db` 的 `objects` 行中 `isNew=true` |
| 点击清除 | 点击带「新增」的卡片 | 正常打开属性抽屉；「新增」消失，`yichuan.db` 中该标记被清除；再次启动仍不显示 |
| 已存在 | 再次扫描 | 不重复登记，也不重置用户已清除的「新增」标记 |
| 不删除 | 自动扫描期间移除某个已登记目录 | 自动扫描只增不删；缺失条目仍由本地库刷新按钮对账 |
| 手动添加 | 通过「添加目录」或拖入新增目录 | 正常登记，但不显示「新增」 |

## 12. 草稿任务取消（D89）

| 场景 | 操作 | 结果 |
|---|---|---|
| 单个草稿取消 | 并发上限 1，先启动一个长任务，再批量入队若干任务；点某个排队草稿的「取消」 | 该任务变为「已取消」，不再开始执行；活动任务不受影响 |
| 取消所有草稿 | 多个任务排队时点顶部「取消所有草稿（N）」 | 所有 `draft` 且未派发的任务一次性取消；刷新/重载后仍保持已取消 |
| 已开始不可取消 | 对已经进入 packing/uploading/dispatching 或已派发的任务调用取消 | 拒绝并提示「任务已经开始执行，不能取消」；任务继续原流程 |
| 分组展示 | 取消后查看任务中心 | 新增「已取消」分组，任务带「⊘ 已取消」；不混入「进行中/已完成/失败」 |
| 状态持久化 | 取消后重启 APP | 任务保持 `cancelled`，不会重新入队 |
| 自动化覆盖 | `unit.engine.tasks.test.ts` D89 用例 | 单个取消、批量取消、已开始拒绝通过（`npm test` 154/153） |



## 13. SQLite 与数据目录（D90）

| 场景 | 操作 | 结果 |
|---|---|---|
| 默认目录 | 程序目录没有 `data/`，启动新版本 | 数据写入 `%APPDATA%/Yichuan`（SQLite + 小型 JSON），不复制/创建程序目录 `data/` |
| 便携模式 | 在程序目录手动创建空 `data/` 后启动 | 数据写入 `data/`，按全新便携安装初始化；**不**从 appdata 导入 |
| 已有便携数据 | `data/` 已有数据后再次启动 | 原地使用，不读取 appdata |
| 移除便携目录 | 关闭 APP，删除程序目录 `data/` 后启动 | 回到默认 `%APPDATA%/Yichuan`，不自动迁移便携数据 |
| SQLite 内容 | 查询当前数据目录下的 `yichuan.db` | `tasks` / `objects` / `remote_repos` / `remote_repo_caches` 行数与快照一致；`config.json` 不含 `repoCache` |
| 任务持久化 | 添加/取消/完成任务后重启 | 任务状态保持，不再整文件重写 `tasks.json` |
| 本地库持久化 | 添加/删除/标记新增后重启 | 对象行保持，`isNew` 标记保持 |
| 远程缓存持久化 | 刷新远程仓库后重启 | 账号仓库列表与 `fetchedAt` 从 SQLite 恢复，不访问网络 |
| 损坏回退 | 同目录旧 `index.json`/`tasks.json` 损坏后再启动 | 对应旧文件改名为 `.bad`，SQLite 空表启动，不阻塞 APP |
| 自动化覆盖 | `unit.engine.store` SQLite migration 用例 | 同目录旧 JSON 一次导入、改名 `.migrated`、重载不重复（`npm test` 154/153） |

## 14. 自检后台并发（D91）

| 场景 | 操作 | 结果 |
|---|---|---|
| 自检立即返回 | 设置 → 替身 → 自检 | 按钮变「自检中…」，立即返回，不阻塞 UI |
| 自检中切换账号 | 账号 A 自检进行中切到账号 B | 切换成功，A 任务继续运行 |
| 多账号同时自检 | A 自检中切到 B 再自检 | 两个 doctor 任务并发，各自更新自己的 `relay.lastSelfCheck` |
| 任务账号绑定 | 查看任务中心 | 自检 doctor 任务带发起时的 `accountId`，不再是无账号任务 |
| 结果展示 | 自检完成 | 当前账号显示通过/失败结果；失败显示原因 |
| 自动化覆盖 | `e2e.doctor` 后台自检用例 | 立即返回、任务带账号、运行中可切账号、结果写到原账号（164/164） |

## 15. 设置页清理与任务保留（D92）

| 场景 | 操作 | 结果 |
|---|---|---|
| 移除通知说明 | 打开设置 | 「通知」分区不再显示「任务结束…唯一反馈渠道」说明 |
| 移除全局传输路径 | 打开设置 | 没有「默认的传输路径」分区；同步仍默认 relay，失败回退 git |
| 仓库级传输 | 打开 repo 属性 | 仍可选择「默认：OneDrive + 替身」或独立 relay/git |
| 保留数量 | 设置 → 任务中心，输入 1–10000 并保存 | 配置写入 `advanced.completedTaskRetention`，超限时裁剪最旧 done 记录 |
| 非法保留数量 | 输入 0 或 10001 | 提示必须是 1–10000，不保存 |
| 清空已完成 | 任务中心 → 清空已完成任务记录 | 弹二次确认；确认后只删除 done，进行中/失败/失效/已跳过/已取消保留 |
| OneDrive 容量 | 授权后或首次打开设置 | 自动拉取并显示「已用 / 总量」；无需手动刷新 |
| 自动化覆盖 | `unit.engine.store` retention 用例 | trim 自定义上限与 clearCompleted 只删 done（164/164） |

## 16. 多账号同步账号选择（D93）

| 场景 | 操作 | 结果 |
|---|---|---|
| 当前账号不拥有目标仓库 | 激活 k6i，同步 `kaikaiiiiiii/zcode-helper` | 任务自动绑定 owner 账号 `kaikaiiiiiii`，替身 push 成功，而不是用 k6i 的 PAT 失败 |
| 探测远端 | 对象 owner 与当前账号不同 | 使用 owner 账号的 read/pull PAT 探测 |
| 重试失败任务 | 旧任务绑错账号 | 重试时按目标 owner 重新绑定账号 |
| 自动化覆盖 | `e2e.push.test.ts` 新用例 | 当前账号非 owner 时 sync 仍成功（164/164） |

## 17. 每库替身账号（D94）

| 场景 | 操作 | 结果 |
|---|---|---|
| 默认账号 | 打开 repo 抽屉 | 「使用替身」默认选中登录名与 remote owner 匹配的账号 |
| 独立保存 | 切换到另一个账号 | `objects.accountId` 写入该 repo，不影响其他 repo |
| 后续任务 | 切换后 push/fetch/sync | 任务使用所选账号的 PAT 与替身 |
| 显式覆盖 | 账号与 owner 不同 | 优先使用显式选择，而不是 D93 的 owner 默认 |
| 自动化覆盖 | `e2e.push.test.ts` 新增断言 | setObjectAccount 持久化，随后 createTask 绑定该账号（164/164） |

## 18. `HEAD` 哨兵克隆修复（D95）

| 场景 | 操作 | 结果 |
|---|---|---|
| 无分支克隆 | 添加面板粘贴 public URL，直接克隆 | 任务 target 从 `HEAD` 解析为 `refs/heads/main`，替身成功返回 bundle |
| 失败提示 | 旧版本 | 替身拒绝裸 `HEAD`，APP 误报 internal / 提示导出日志 |
| 任务记录 | 成功后查看任务 | `target.ref` 已是完整 ref，不再停留在 `HEAD` |
| 实际验证 | 克隆 `wilkcraft/stikly` | 任务 done，`D:\Coding\stikly` 出现 `.git` 与 `commit 1.4.8` |
| 自动化覆盖 | `unit.engine.remoteBranches.test.ts` | 无 ref clone 断言 done + target `refs/heads/main`（164/164） |

## 19. 2026-11-28 审计修复回归（D96）

| 问题 | 验证 |
|---|---|
| A1 移除入口 | 本地库卡片右键菜单出现「移除…」，确认框只移除索引 |
| A2 改发布目标 | 已有目标的目录打开「修改发布设置」，URL/分支表单可见 |
| A3 dispatch run id | 请求体带 `return_run_details`；fake 204 用例仍能时间窗绑定 run；run 标题只含 txn 输入 |
| A4 retry 字段 | e2e retry 保留 url / localRef / mergeInto / transport |
| A5 自检账号 | e2e：任务账号收结果，切换后的激活账号不被污染 |
| A6 轮询容错 | 单测：连续 3 次 run 查询失败后仍 done |
| A7 重启 deadline | runTick 对 dispatchedAt 超 7h 的任务结算 timeout |
| B1 传输 radio | 交接对象时显示值跟随 `object.transport` |
| B2/B3/B4 | owner PAT、批量分支默认空、下载超时后台补登记 |
| C1/C2 | Graph 网络错误重试；空 entry 产生合法空 tar，不打包 `.git`/`.yic` |
| C3/C4/C5/C6/C7 | 宽限远端重试、token single-flight、snapshot 基点短路、跨平台路径、批量账号同步 |

## 20. 账号「上次检查」不随切换变化（D97）

| 场景 | 操作 | 结果 |
|---|---|---|
| 激活账号显示实时检查 | 打开设置 | active 账号的检查时间来自刚完成的 PAT 检查，并立即持久化 |
| 切走后 | 切到另一个账号 | 原账号保持同一时间，不再回落到旧的 6 天前 |
| 切回 | 再切回原账号 | 时间仍为持久化值，不出现两个值 |
| 切换瞬间 | 切换账号 | 先把 outgoing 账号的 live report 写回再切 |
| 自动化覆盖 | `unit.engine.accounts.test.ts` | 先把账号时间改成 6 天前，snapshot 后切走/切回，时间不回归（166/166） |
| 探测竞态（2026-12-13 修复） | 冷探测窗口内并发 `snapshot()` 与 `addAccount()` | 新账号的 `login` / `lastCheckedAt` / `permissions` 全部保持空，`configured.github` 仍为 false，磁盘 `config.json` 同上；用例 `unit.engine.accounts.test.ts`（166/166）。修复：快照在 await 之前固定被探测账号，`persistLivePermissionReport` 不再按「当前 active」推断归属 |

## 21. 终态任务进度条（D98）

| 场景 | 操作 | 结果 |
|---|---|---|
| 失败任务 | 打开任务中心失败组 | 8 段进度条全部走完并显示红色，阶段标签「失败」 |
| 已完成任务 | 已完成组 | 8 段全绿，阶段标签「已完成」 |
| 跳过/取消 | 对应分组 | 8 段灰色，不再保留蓝色 current |
| run 结束等待结果 | 自检 / 下行任务 | 阶段切到「回传」，期间不再显示「执行」 |
| 自检失败 | doctor run failure | 最多等 5 秒失败结果包，随后进入失败组 |
| 实机检查 | 任务中心 | `进行中 0`，失败自检任务全段红色、阶段「失败」 |
| 失败任务文案 | 让 run 以失败结束 | 失败任务行不再显示「等待失败结果包」；详情「状态」只显示「失败」 |

## 22. 多根工作区与本地库筛选（D99）

> D100 已把「多行编辑 + 左上角下拉 + 所有工作区」换成「目录选择器 + 侧栏工作区行 + 其他」；D101 让工作区根不再作为库登记。下表是 D99 时期的记录，**当前验收见 §23**。

| 场景 | 操作 | 结果 |
|---|---|---|
| 旧配置迁移 | 启动带 `workspace.root` 的 config.json | 自动变成 `workspace.roots: [root]`，无需用户操作 |
| 多行编辑 | 设置 → 工作区，输入 3 行并保存 | 每行一个目录；`roots` 保留全部，`validRoots` 只含存在的目录 |
| 缺失路径 | 输入不存在的盘符 | 保存不报错；扫描与下拉忽略该路径 |
| 多根扫描 | 两个存在根各有一个子目录 | 两个子目录都登记进本地库（`scanner` 与 e2e 用例） |
| 下拉筛选 | 本地库左上角选择某个工作区 | 只显示该工作区下的库；搜索与多选只作用于可见列表 |
| 所有工作区 | 选择「所有工作区」 | 恢复全部库 |
| 批量安全 | 多选后切换工作区 | 自动退出批量选择，不会误操作隐藏的库 |
| 实机检查 | 本地库 | 下拉显示「所有工作区」+「Coding（D:\\Coding）」；切到空工作区显示「没有匹配的代码库。」 |

## 23. 工作区侧栏入口与只可选路径（D100/D101/D102）

| 场景 | 操作 | 结果 |
|---|---|---|
| 路径只能选不能输 | 设置 → 工作区 | 每个工作区一行：行内是完整路径 + [移除]，下方 [选择目录…]；没有文本框，选中目录即保存 |
| 重复添加 | 再次选择同一目录 | 提示「这个目录已经在工作区列表里」，列表不变 |
| 移除工作区 | 点某行 [移除] | 只从 `workspace.roots` 移除；目录、已登记对象都不动 |
| 侧栏分组 | 打开 APP | 侧栏第一组是「工作区」：每个存在的工作区一行（目录名 + 库数，悬停显示完整路径）；没有「所有工作区」 |
| 切换范围 | 点另一个工作区行 | 本地库面板只显示该工作区下的库；页面上方显示「工作区 / 名称 / 完整路径」 |
| 工作区掉线 | 拔掉工作区所在的盘后再点 | 选中项回退到第一个存在的工作区；该行从侧栏消失，配置里仍保留条目 |
| 其他 | 手动添加一个不在任何工作区下的目录 | 侧栏出现「其他」行，该库只在这里显示；没有这类库时「其他」不出现 |
| 嵌套工作区 | 配置 `D:\code` 与 `D:\code\work` 两个工作区 | `work` 不再作为 `D:\code` 下的库出现；`work` 自己的子目录在它自己那行显示（`scanner` 用例：`unit.engine.scanner.test.ts`） |
| 已登记的嵌套根 | 旧版本已把 `work` 登记成库 | 列表里隐藏它（索引不删），30 秒自动扫描不会重新登记 |
| 工作区为空 | 清空全部工作区 | 侧栏只显示「其他」；本地库页显示「没有工作区之外的本地库。」 |
| 批量安全 | 多选后切换工作区行 | 自动退出批量选择，不会误操作隐藏的库 |
| 探测竞态 | 冷探测窗口内并发 `snapshot()` 与 `addAccount()` | 新账号 `login/lastCheckedAt/permissions` 保持空（`unit.engine.accounts.test.ts`） |

> 自动化覆盖：嵌套根排除（`unit.engine.scanner.test.ts`）、探测竞态（`unit.engine.accounts.test.ts`）已进 `npm test`；侧栏、其他、设置页行为是渲染层，当前无自动化测试，按上表手工验收。

## 24. 轻度扫描 / 深度扫描（D104）

| 场景 | 操作 | 结果 |
|---|---|---|
| 启动 | 已有 N 个库，重启 APP | 只读 SQLite + 一次 `readdir`（已登记库不 stat、不跑 git）；类型/远端/分支/发布目标直接来自持久化缓存，窗口立刻可用 |
| 重启后的显示 | 重启 APP 打开本地库 | 卡片仍显示 repo/普通目录、`owner/repo` 远端、当前分支与发布目标（`unit.engine.store` 覆盖持久化回读） |
| 旧库升级 | 从旧版本（索引里没有 kind/remote）升级后启动 | 先按缓存渲染（可能短暂显示普通目录），后台一次性重建全部库信息并回写；之后启动不再重建 |
| 新目录 | 在工作区里新建一个普通目录 | 30 秒内自动登记并标「新增」；该目录才做深度扫描 |
| 嵌套根 | 工作区里出现另一个工作区的目录 | 不作为库登记（D101） |
| 目录消失 | 在资源管理器里删除某个库 | 30 秒内卡片标「本地缺失」，索引保留（D48） |
| 目录恢复 | 把目录放回去 | 下一次轻度扫描清除「本地缺失」标记 |
| 手动刷新 | 点本地库工具栏刷新（某工作区） | **深度扫描**：重新分类、重读类型/远端/当前分支；新增与缺失计数进 toast |
| 手动刷新（其他） | 在「其他」范围点刷新 | 只对不在任何工作区的库做存在性检查 |
| 外部改属性 | 在外部 `git init` 或删 `.git` | 自动路径**不**检测；点手动刷新后更新（D104 的取舍） |
| 快照开销 | 连续触发多次快照 | 不再 stat 工作区根（读缓存），断线盘不会拖住界面 |
| 自动化覆盖 | `e2e.workspaceScan.test.ts` | 轻度扫描登记新目录、标记消失、`refreshWorkspace` 深度扫描计数（167/167） |

## 25. 启动性能（D106）

| 场景 | 指标 | 修复前 | 修复后（实测） |
|---|---|---|---|
| 冷启动 | `service.init()`（真实数据 417 对象） | 2,240–5,200 ms | **88 ms** |
| 冷启动 | 真实日志「启动 → 服务已就绪」 | 5.2–12.1 s | 待冷启动复测（init 已降到 88 ms） |
| 工作区扫描 | 415 目录 × 417 对象 | 5,107 ms（≈17.3 万次 `realpathSync.native`） | **30 ms**（≈1.2k 次） |
| 规模 | 200 / 400 个库的 init | 1,736 / ≈7,000 ms | **43 / 82 ms**（线性） |
| 首个快照 | 冷启动是否等网络 | 等 PAT 探测（2–4 次 GitHub 请求，30 s 超时） | 立即返回持久化值，后台探测后刷新 |
| 首个快照 | 体积（真实数据） | 700,081 B | 未变（瘦身属 D107 待定） |
| 渲染首块 | JS | 880,799 B | **346,577 B**（−61%） |
| 验收判据 | `init:scan` | — | ≤ 100 ms（400 条目/400 对象） |
| 验收判据 | 窗口可见 | 5 s 级 | ≤ 1.0 s（需在真实 GUI 冷启动上复测） |
| 验收判据 | 30 秒轻扫描主线程阻塞 | ~5 s | ≤ 100 ms |

> 测量方式：真实数据目录的只读副本 + `out-test` 编译产物（`createYichuanService` + `init` + `scanWorkspaceLightly`），用 `performance.now()` 与 `fs.realpathSync.native` 计数。GUI 冷启动（窗口可见/首帧）尚未插桩复测。

## 26. 启动懒加载（D107）

| 场景 | 操作 | 结果 |
|---|---|---|
| 启动不遍历 | 冷启动后立即看本地库 | 只读配置 + SQLite 对象列表；`init()` 期间 readdir/stat 均为 **0**（实测） |
| 启动耗时 | 真实数据（417 对象） | `init()` = **21 ms**（D106 后 88 ms，D107 前 2,240 ms） |
| 首帧 | 冷启动 | 本地库页直接渲染缓存卡片，无等待 |
| 打开工作区页 | 进入本地库 | 先用缓存渲染，再发 `verifyWorkspace`（readdir + 存在性，实测 **73 ms / 3 次 readdir**），完成后刷新 UI |
| 新目录 | 在资源管理器里新建目录后打开本地库 | 打开页面即登记并标「新增」；不打开页面则不会扫描 |
| 盘符掉线 | 根不可达时打开本地库 | 首次核对前侧栏仍显示该根（乐观），核对后从侧栏消失（配置保留） |
| 懒加载界面 | 首次打开设置 / 任务中心 / Github / 属性抽屉 | 只加载对应 chunk；首块 JS 346 KB → **282 KB** |
| 后台迁移 | 冷启动 | `.yic/publish` 迁移与 D105 升级检查在 `setImmediate` 里执行，不阻塞 init |
| 自动化覆盖 | `e2e.workspaceScan.test.ts` | 「startup: the workspace is not traversed until the library page asks (D107)」（168/168） |

## 27. 任务表按需加载（D108）

| 场景 | 操作 | 结果 |
|---|---|---|
| 启动不读任务 | 冷启动（真实数据 611 条任务） | `init()` 不读 tasks；首个快照 `tasks = 0`、payload 205 KB（原 700 KB） |
| 任务随后出现 | 首帧之后约 5 ms | `requireEngine()` 加载任务表、裁剪历史、建引擎并发 `tasks-loaded`，UI 自动刷新到 611 条 |
| 首个任务操作 | 打开任务中心 / 新建任务 / 重发 / 取消 | 入口都 `await requireEngine()`，不会因任务尚未加载而报错或丢任务 |
| 恢复在途任务 | 上次有未结束任务 | 任务表加载后引擎照常调度（原有 D22/A7 行为不变） |
| 关闭时序 | 启动后立即退出 | `dispose` 等惰性加载落定再关库，不产生半读状态 |
| 自动化覆盖 | `npm test` | 168/168（任务相关 e2e 全部通过） |

## 28. API 代理（D109）

| 场景 | 操作 | 结果 |
|---|---|---|
| 默认 | 全新安装 / 旧配置升级 | `config.proxy = { mode: 'system', host: '', port: 0 }`，跟随系统；旧 `config.json` 缺该键时自动补默认 |
| 跟随系统 | 设置 → 代理 → 跟随系统 | 会话代理设为 `system`（Chromium 读 Windows 设置/PAC，与浏览器一致）；API 请求经该系统代理 |
| 手动 | 填 `127.0.0.1` + `7890` 并保存 | 会话代理设为 `fixed_servers`（`127.0.0.1:7890`）；保存后立即应用（关闭旧连接）；再查 `settings/snapshot` 与磁盘配置一致 |
| 强制直连 | 选择强制直连并保存 | 会话代理设为 `direct`；系统代理与 PAC 被忽略 |
| 校验 | 手动模式留空地址 / 端口 0 / 端口 70000 | 前端提示、内核拒绝（`invalid_request`），配置不变 |
| 切换 | system → manual → direct | 已填的 host/port 保留，方便切回手动 |
| git 不受影响 | 任意代理模式下推送/拉取 | `git` 子进程无 `HTTP(S)_PROXY` 注入；直连与 OD + 替身两条路径行为不变 |
| 回环绕过 | 本地 HTTP 服务 / 开发服务器 | 本地回环请求不经代理 |
| 自动化覆盖 | `npm test` | 175/175（新增：配置默认/旧配置/校验/映射/服务应用与校验/GitHub 客户端注入 fetch） |

> Electron 网络栈冒烟（2026-12-13，Electron 45.4.1，headless main 进程）：
> 1) `session.setProxy({ mode: 'fixed_servers', proxyRules: '127.0.0.1:<port>' })` 后 `net.fetch('http://proxy-smoke.invalid/ping')` 返回 200 `PROXIED`，本机代理记录到 `GET http://proxy-smoke.invalid/ping` —— **手动代理对 net.fetch 生效**；
> 2) 切到 `{ mode: 'direct' }` 后访问本机 HTTP 服务返回 `LOCAL`，代理未再收到请求 —— **直连模式生效且回环绕过代理**。
> 未做的部分：真实 Clash/PAC 环境下的「跟随系统」、以及带鉴权的代理（当前只支持无鉴权 host:port）。


## 29. 本地库刷新包含远端一致性检查（D110）

| 场景 | 操作 | 结果 |
|---|---|---|
| 手动刷新 | 本地库工具栏点刷新（某工作区） | 深度扫描该工作区的一级子目录；随后对范围内每个 GitHub git 库执行一次探测（同抽屉「刷新」，只读远端 ref） |
| 卡片逐张更新 | 刷新期间观察网格 | 每完成一个库，该库卡片的 badge 立即变化（object-updated 携带新 badge），不需要等整轮结束 |
| 范围 | 在某个工作区点刷新；再在「其他」点刷新 | 只处理该工作区的库；「其他」作为独立范围，只处理不属于任何工作区的库（仅用于范围划分） |
| 跳过项 | 无 GitHub 远端的库 / remote:// / 普通目录 | 不探测，保持原状态 |
| 失败 | 某个库探测失败（断网/无权限） | 该库 badge 变「未知」，计入「N 个远端检查失败」，其它库继续 |
| 汇总 | 刷新结束 | toast 显示：新增 / 更新 / 已检查远端 N 个 / N 个远端检查失败 / N 个目录缺失 |
| 自动化覆盖 | e2e.libraryRefresh.test.ts | 2 项：其他范围逐库探测并发出带 badge 的 object-updated；工作区范围只探测该根下的库（177/177） |

> 手工观感（卡片动画、大库量下的并发耗时）未在本环境验证；探测并发为 4，GitHub API 速率限制下大量库可能耗时较长。

