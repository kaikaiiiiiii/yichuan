# Yichuan 库/目录操作与替身契约 v1.0（标准）

> **本文是 Yichuan 的功能标准。**它定义“有哪些库/目录、每种对象允许做什么、操作产生什么结果、失败如何表现”，以及替身（GitHub Actions 执行端）的输入输出契约。
>
> - 后续开发以本文为准；GUI / CLI 只是操作的组织方式，**调整菜单、按钮、布局不改变本文定义的操作文义与可用性**。
> - [`DECISIONS.md`](DECISIONS.md) 是产品决策讨论记录，只作背景参考，不是功能标准；两者冲突时以本文为准。
> - [`DESIGN.md`](DESIGN.md) 描述系统结构，[`FUNCTIONS.md`](FUNCTIONS.md) 是功能清单，[`GUI.md`](GUI.md) 是界面组织；它们都受本文约束。
> - 原 `RELAY.md` 已并入本文第二部分；本文的 §0–§13 即原替身契约。
>
> **改本文的规则**：改变操作可用性、输入输出或语义，必须先改本文，再改实现与 GUI；只改 GUI 不得视为功能变更。

---

# 第一部分：库与目录操作

## A. 总则

### A1. 两层对象

Yichuan 只区分两层对象：

1. **远端库（remote library）**：当前 GitHub 账号下的仓库缓存。它不是本地对象，不写入本地索引；刷新它只更新缓存列表。
2. **本地对象（local object）**：写入本地对象索引（SQLite `objects` 表）的一个本地路径，`kind` 为：
   - `repo`：本地 git 仓库；
   - `dir`：普通目录或发布目录。

除此之外只有**任务（task）**和**批量操作（batch）**；它们不是第三种对象。

### A2. GUI 的边界

GUI 可以决定：

- 操作放在哪里（卡片、右键、抽屉、批量抽屉、设置页）；
- 怎么展示（按钮文案、图标、排序、搜索、多选方式）；
- 什么时候允许点击（例如抽屉打开时是否显示）。

GUI **不能**单方面定义：

- 哪种对象允许做哪种操作；
- 操作的输入、结果、失败原因；
- 操作是否产生任务、是否修改磁盘/远端/`.yic`；
- 批量操作是否原子、是否并发。

以上全部以本文为准。

### A3. 操作记录格式

每个操作定义包含：

- **适用对象**：远程库 / 本地 repo / 本地普通目录 / 本地发布目录；
- **前置条件**：凭据、路径、映射、目标等；
- **结果**：返回值、任务、磁盘变化、远端变化；
- **失败**：用户可见的错误类别与可采取动作；
- **批量性**：是否可被批量操作调用。

## B. 对象类型与判定

### B1. 远程库

远程库不是本地对象，不存在 `kind`。它由当前 GitHub 账号的仓库缓存表示：

- 缓存内容来自 `GET /user/repos`；
- 只有显式刷新才访问 GitHub；
- 每行是一个远端仓库，带 `owner/name/fullName/defaultBranch/private/htmlUrl`；
- 远程库操作直接使用 `owner/repo` 坐标，不要求本地存在同仓库对象。

### B2. 本地 git 仓库（`kind: repo`）

判定：本地路径是目录，且目录内存在 `.git`。

- 拥有本地分支、remote、upstream 映射和当前检出分支；
- 可执行探测、单分支推/拉、同步、传输路径设置；
- 即使目录里同时存在 `.yic/publish`，只要存在 `.git`，仍按 git 仓库处理；发布操作不适用于 `repo`。

### B3. 本地普通目录（`kind: dir`，无发布目标）

判定：本地路径是目录、没有 `.git`，没有有效的 `.yic/publish`。

- 可执行发布、初始化 git；
- 不具备同步、推/拉、分支操作；
- 初始化 git 后原地变成 `repo`，操作集合随之切换。

### B4. 本地发布目录（`kind: dir`，有发布目标）

判定：本地路径是目录、没有 `.git`，且存在**有效**的 `.yic/publish`。

- 发布目标由 `.yic/publish` 定义，索引里的 `target` 只是它的镜像；
- 可执行发布（覆盖/追加）、修改发布目标、初始化 git；
- **不允许同步**——它不是 git 仓库；
- 删除/改坏 `.yic/publish` 后，刷新元数据会把对象降级为普通目录（不再有发布目标）。

### B5. 远端登记项（`remote://`）

`path` 形如 `remote://owner/repo` 的索引项代表“只登记远端、没有本地 checkout”：

- 不做文件系统存在性检查；
- 不执行打开目录/终端；
- 其余远端操作与远程库一致；
- 刷新本地库时跳过它的路径检查。

### B6. 判定优先级与失效

1. 真实目录存在时：`.git` 优先，其次 `.yic/publish`，再次普通目录；
2. 本地路径不存在/不是目录/不是 git 仓库时，本地对象操作必须**明确失败**，不能静默当成“未知”或空操作；
3. 「刷新本地库」只做存在性对账：不存在的本地对象从索引移除，`remote://` 跳过，权限错误保留并报告。

### B7. 入库与工作区

| 操作 | 输入 | 行为 | 边界/失败 |
|---|---|---|---|
| 添加单个路径 | 一个本地路径 | 自动判定为 repo / 普通目录 / 发布目录并写入索引；含 `.yic/publish` 时同时得到发布目标 | 路径不存在/不是目录/重复登记 → 拒绝；不移动或复制磁盘内容 |
| 拖入/批量添加 | 多个本地路径 | 逐个执行“添加单个路径”；重复跳过，失败单独报告 | 一个失败不回滚其他成功项；返回新增/重复/失败三组 |
| 自动扫描工作区 | 工作区列表（D99） | **APP 启动时扫描一次，运行期间每 30 秒扫描**；对每个存在的工作区根读取所有一级子目录，有 `.git` → git repo，有 `.yic/publish` → 发布目录，都没有 → 普通目录；新目录自动写入索引，并持久化 `isNew=true` | 不递归；隐藏目录、`node_modules`、系统目录跳过；不存在的工作区路径静默忽略；多个根之间按绝对路径去重；不自动删除已登记对象；工作区列表为空 → 不扫描；手动添加/拖入不标记新增 |
| 设置工作区 | 多行路径（每行一个目录） | 只保存配置：克隆/批量下载的默认落点（第一个存在的根）、扫描范围、本地库筛选下拉的选项 | 路径不存在不报错、不拦截保存，运行时静默忽略；不改变已登记对象，不移动已有对象，不触发扫描 |
| 按工作区筛选本地库 | 下拉：所有工作区 / 某个存在的根 | 只影响本地库面板的显示集合；多选、搜索、批量操作都以当前筛选后的列表为范围 | 切换筛选会退出批量选择，避免误操作被隐藏的库 |

## C. 操作可用性矩阵

符号：● = 核心操作存在；○ = 仅作为批量操作；— = 不允许。

| 操作 | 远程库 | 本地 git 仓库 | 本地普通目录 | 本地发布目录 |
|---|---|---|---|---|
| 刷新远端仓库缓存 | ● | — | — | — |
| 查看远端分支 | ● | — | — | — |
| 克隆分支到本地 | ● | — | — | — |
| 复制分支文件到本地 | ● | — | — | — |
| 删除远端仓库 | ● | — | — | — |
| 删除远端分支 | ● | — | — | — |
| 打开目录 / 终端 | — | ● | ● | ● |
| 探测对象 / 刷新状态 | — | ● | — | — |
| 单分支推 / 拉 | — | ● | — | — |
| 同步已映射分支 | — | ● | — | — |
| 设置传输路径 | — | ● | — | — |
| 发布（覆盖 / 追加） | — | — | ● | ● |
| 修改发布目标 | — | — | ● | ● |
| 初始化本地 git | — | — | ● | ● |
| 移除本地对象 | — | ● | ● | ● |
| 刷新本地库存在性 | — | ● | ● | ● |
| 批量同步 | — | ○ | — | — |
| 批量发布 | — | — | ○ | ○ |
| 批量克隆 / 批量下载 | ○ | — | — | — |

远程库的“批量克隆 / 批量下载”属于远程库操作；本地批量同步/发布属于本地对象操作。批量不改变单对象操作的定义，只是按选中集合逐个调用。

## D. 远程库操作

### R1. 刷新远端仓库缓存

- **输入**：当前 GitHub 账号。
- **行为**：调用 GitHub API 拉取该账号下有权限看到的仓库，写入账号级缓存；不创建本地对象、不产生任务。
- **失败**：无 PAT/权限不足 → 指向设置中的账号；网络错误 → 可重试。
- **GUI 边界**：刷新按钮位置可变；缓存语义不变。

### R2. 查看远端分支

- **输入**：`owner/repo`。
- **行为**：通过 GitHub API 读取远端 heads，默认分支排在最前并标记；只读，不产生任务。
- **缓存**：分支列表写入账号仓库缓存的 `branches` + `branchesFetchedAt`。详情页展开时先显示缓存，同时强制请求最新列表；请求期间只显示小型 loading，不清空旧列表。普通读取接口使用 30 秒短缓存，显式刷新忽略短缓存。
- **失败**：仓库不存在/无权限 → `target_not_found` / `auth`。

### R3. 克隆分支到本地

- **输入**：远端 `owner/repo`、选中的远端分支（至少一个）、本地目标目录。
- **前置**：目标目录必须不存在；本地凭据/替身可用。
- **结果**：产生 `fetch` 任务；成功后创建本地 git 仓库：
  - 选中的分支写入标准 `refs/remotes/origin/<branch>`；
  - 选中一个主分支 checkout，并写入 upstream 映射；
  - 远端 `origin` 指回真实 GitHub URL；
  - 未显式给分支时使用 `HEAD` 哨兵，执行前必须解析成 `refs/heads/<默认分支>` 再进 manifest；任务记录里的 target 也回写这个完整 ref。
- **失败**：目录已存在 → 报错不覆盖；无权限 → `auth`；失败清理占位目录。
- **批量**：BATCH-3 批量克隆按每个仓库的默认分支执行，输入和目标根目录在这里定义。

### R4. 复制分支文件到本地

- **输入**：远端 `owner/repo`、一个远端分支、本地目标目录。
- **前置**：目标目录必须不存在。
- **结果**：产生 `export` 任务；成功后创建**普通本地目录**（无 `.git`），并写入 `.yic/publish`：
  - `remote` = 该 GitHub 仓库 canonical URL；
  - `branch` = 该分支短名；
  - 该目录因此成为**发布目录**，可直接走发布操作。
- **失败**：目录已存在 → 报错；导出失败 → 不留下半成品对象。

### R5. 删除远端仓库

- **输入**：`owner/repo`。
- **前置**：PAT 具备 `delete_repo` 类权限。
- **行为**：调用 GitHub API 删除远端仓库；**不自动移除本地已登记对象**（本地对象仍可能保留，需要用户自行移除或重新创建远端）。
- **失败**：权限不足 → 明确提示缺失权限，不做本地改动。

### R6. 删除远端分支

- **输入**：本地对象上下文（或 remote 坐标）+ 远端 ref。
- **行为**：调用 GitHub API 删除远端分支；不产生任务。
- **GUI 边界**：当前 GUI 可以暂不提供入口，但核心操作定义保留；后续加入入口不改变语义。
- **失败**：分支不存在/权限不足 → 明确报错。

### R7. 打开 GitHub / 跳转本地

这些是**导航**，不是数据操作：

- 打开 GitHub 网页；
- 若本地存在同仓库对象，跳到本地对象详情；
- 不产生任务、不改索引、不改远端。

### R8. 批量克隆（BATCH-3）

见批量操作 BATCH-3：每个仓库按默认分支克隆到共享目标根目录，已有同名目录跳过。

### R9. 批量下载文件（BATCH-4）

见批量操作 BATCH-4：所有仓库按同一个远程分支下载到共享目标根目录下的同名目录，已有同名目录跳过，创建发布目录。

## E. 本地 git 仓库操作

### G1. 登记本地 git 仓库

- **输入**：本地路径。
- **行为**：检查 `.git`，登记为 `repo`；不产生任务。
- **失败**：路径不存在、不是目录、不是 git 仓库 → 拒绝登记；重复路径 → 拒绝。
- **补充**：拖入/扫描/手动添加只是 GUI 入口，登记规则相同。

### G2. 探测 / 刷新对象状态

- **输入**：本地 repo 对象。
- **行为**：读取本地分支、upstream、remote，读取远端 refs（GitHub API；失败时 `git ls-remote` 退路），计算：
  - 本地领先 / 远端有更新 / 分叉 / 一致 / 未知；
  - 只更新状态与显示，不传输对象、不产生任务。
- **失败**：本地路径失效 → `local_git`；远端不可读 → 状态未知并提示。

### G3. 单分支推送

- **输入**：repo 对象 + 本地分支 ref。
- **前置**：该分支有对应远端目标/映射；推送凭据可用。
- **行为**：产生 `push` 任务；按分支实际 upstream remote 选路（GitHub 可 relay/git；非 GitHub 只能 git 直连）。
- **失败**：远端已变 → 先拉取；无权限 → 换凭据；本地分支不存在 → 修本地仓库。

### G4. 单分支拉取

- **输入**：repo 对象 + 本地分支 ref。
- **行为**：产生 `fetch` 任务：
  - 当前检出分支：fetch + merge（等价 `git pull`，含冲突）；
  - 非当前分支：只更新远端跟踪 ref（等价 `git fetch`），不 merge；
- **失败**：合并冲突 → 在本地解决；包损坏 → 重发。

### G5. 同步已映射分支

这是 F22 的核心操作，也是 GUI「同步」按钮的语义：

- **输入**：repo 对象；`all=true` 表示全部分支，`all=false` 表示当前分支。
- **前置**：
  - 只处理存在 `branch.<name>.remote` + `branch.<name>.merge` 映射的分支；
  - 没有映射 → 报错，不做静默空操作。
- **判定与任务**：

| 本地与远端关系 | 任务 |
|---|---|
| 一致 | 不产生任务 |
| 本地领先 | 只 push |
| 远端有更新 | 只 fetch |
| 分叉 | 先 fetch，再 push |
| 未知 | 不产生任务 |

- **执行**：
  - GitHub + relay：替身按 §4.1/§4.2 传 bundle；本地应用 fetch 后，只对当前分支 merge，其它映射分支仅更新 tracking ref。
  - git 直连：只对当前分支执行 `git pull --ff-only` 然后 `git push`；非 GitHub remote 或 repo 选择 git 时走这条。
  - **账号**：按目标 GitHub remote 的 owner 选择对应账号的 PAT / 替身；不是永远使用当前激活账号（D93）。仓库属性里显式选择的「使用替身」账号优先于 owner 默认（D94）。
- **失败**：单分支失败不中止其它分支；每个分支是独立任务，失败不构成事务回滚。
- **批量**：BATCH-1 批量同步逐对象调用，同一对象仍串行。

### G6. 设置传输路径

- **输入**：repo 对象；`inherit` / `relay` / `git`。
- **行为**：保存仓库级偏好；不产生任务。
- **规则**：
  - 非 GitHub remote 永远走 git 直连，即使偏好是 relay；
  - 保存偏好永远允许，实际执行按分支 remote 回退。

### G7. 打开目录 / 终端

- 导航操作，不改索引、不产生任务；`remote://` 登记项不可用。

### G8. 移除本地对象

- **行为**：只从索引移除，**不动磁盘、不动远端、不删 `.yic`**。
- **失败**：对象不存在 → 报错；磁盘目录保留。

### G9. 刷新本地库存在性

- **输入**：全部本地对象。
- **行为**：逐个检查本地路径是否存在且为目录；不存在的条目从索引移除；`remote://` 跳过；权限/IO 错误保留并报告。
- **边界**：不重新扫描工作目录、不重新探测远端、不修改 `.git`/`.yic`。

### G10. 批量同步（BATCH-1）

见 BATCH-1：逐个 repo 执行 G5，跳过非 repo/无映射/已有任务的对象。

## F. 本地普通目录操作

### D1. 登记普通目录

- **输入**：本地路径。
- **行为**：没有 `.git` 的目录登记为 `dir`；如果已有 `.yic/publish`，登记后即按发布目录处理。
- **失败**：路径不存在/不是目录 → 拒绝；重复路径 → 拒绝。

### D2. 发布（覆盖 / 追加）

- **输入**：目录对象、发布远端 URL（可省略，沿用已有目标）与分支、模式：
  - `mirror` 覆盖：目标分支最终树 = 快照，快照之外的文件被删除；
  - `overlay` 追加：快照叠加到已有树，快照之外的文件保留。
- **前置**：可解析 GitHub 目标；需要推送凭据；目标不存在时按 `createIfMissing` 决定创建仓库。
- **行为**：
  1. 将发布目标写入 `.yic/publish`（`remote`、`branch`、`lastUpdate`）；
  2. 产生 `snapshot` 任务；
  3. 替身生成确定性提交并推送；
  4. 目标仓库不存在且允许创建时，先由 APP 创建（默认 private）。
- **失败**：远端已变/非快进 → 提示先拉取或确认 force；无权限 → 换凭据；目标不存在且禁止创建 → `target_not_found`。
- **注意**：发布**不会**把普通目录变成 git 仓库；它只写 `.yic` 和目标元数据。

### D3. 修改发布目标

- 与 D2 共用发布流程；改变 `remote`/`branch` 时先更新 `.yic/publish`，再产生发布任务。
- 已有发布目录再次发布时，目标默认沿用 `.yic`；只有显式提供新目标才切换。

### D4. 初始化本地 git

- **输入**：普通/发布目录。
- **行为**：执行 `git init`，对象原地变为 `repo`；不产生任务。
- **后果**：发布目录的 `.yic` 可以保留，但对象类型变为 repo，发布操作不再适用；同步/推拉操作开始可用。

### D5. 打开目录 / 终端

- 导航操作；不改索引、不产生任务。

### D6. 移除 / 批量发布

- 移除见 G8；
- 批量发布见 BATCH-2。

## G. 本地发布目录操作

### P1. 发布目标判定

发布目录由 `.yic/publish` 定义：

```text
remote: https://github.com/owner/repo.git
branch: gh-pages
lastUpdate: 2026-11-25T12:00:00.000Z
```

- `remote` 必须是 GitHub canonical URL；
- `branch` 是短分支名；
- `lastUpdate` 是**发布目标配置最后一次写入**的时间，不是最后一次成功发布时间；
- 同目录 `.yic/.gitignore` 内容为 `*`，保证 `.yic` 不被发布；
- 索引中的 `target` 是 `.yic` 的镜像；刷新时文件优先。

### P2. 发布到现有目标

- 输入与 D2 相同，但目标默认来自 `.yic/publish`；
- 发布模式由调用方指定：单次界面可以选择覆盖/追加；**批量发布对已有 `.yic` 默认 overlay（差分更新）**；
- 发布成功后远端产生确定性提交，不产生重复提交；
- **同步操作不适用于发布目录**，即使它有远端地址。

### P3. 修改发布目标

- 与 D3 相同；写 `.yic/publish` 并发布到新目标。

### P4. 初始化本地 git

- 与 D4 相同；转换后发布操作不再适用。

### P5. 打开 / 移除

- 打开见 G7；移除见 G8。

### P6. 批量发布

- 见 BATCH-2：已有 `.yic` 的目录按原目标 overlay；普通目录按账号/目录名/分支发布，远端已存在则跳过。

## H. 批量操作

批量操作**不是新语义**：它是按选中对象逐个调用上述单对象操作，并记录每个对象的结果。

### H1. 通用规则

- 输入是对象 ID / 远端坐标集合，**与 GUI 的搜索、排序、多选方式无关**；
- 每个对象独立预检、独立执行；
- 不可执行项记录为 `state='skipped'` 的任务，带原因；
- 失败项记录为失败任务，不回滚已成功的对象；
- 所有产生的任务带 `batchId` / `batchLabel`；
- 批量不保证整体成功，也不是事务；
- 任务并发按 J3：不同对象可并发，同一对象严格串行。

### H2. BATCH-1 批量同步

- 对每个选中本地对象执行 G5；
- 非 repo、无映射、已有进行中任务 → 跳过并记录原因；
- `all=true` 同步所有映射分支，`all=false` 只同步当前分支。

### H3. BATCH-2 批量发布

- 只处理 `dir` 对象；
- 已有 `.yic` 发布目录：按原目标执行 **overlay** 发布；
- 普通目录：目标为 `<所选账号登录名>/<目录 basename>/<输入分支>`；
  - 远端已存在 → 跳过；
  - 不存在 → 走正常新建 + 发布；
  - 多个所选目录同名 → 跳过冲突项；
- 账号下拉默认第一个账号；分支由批量输入统一指定。

### H4. BATCH-3 批量克隆

- 只处理远程库坐标；
- 所有仓库使用共享目标根目录，落地为 `根目录/仓库名`；
- 每个仓库按**默认分支**克隆；
- 本地已有同名目录 → 跳过；
- 每项产生一个 clone 的 `fetch` 任务。

### H5. BATCH-4 批量下载文件

- 所有仓库使用共享目标根目录和**同一个远程分支名**（可输入，如 `gh-pages`）；
- 每个仓库下载该分支文件并创建 `.yic` 发布目录；
- 本地已有同名目录 → 跳过；
- 所有仓库先完成预检并同时入队 export 任务，再等待各任务完成，允许引擎并发执行。

## I. 任务、传输与并发

### J1. 操作与任务

| 操作 | 任务 kind |
|---|---|
| 克隆分支 / 批量克隆 | `fetch` |
| 单分支拉取 / 同步的拉取部分 | `fetch` |
| 单分支推送 / 同步的推送部分 | `push` |
| 发布 / 批量发布 | `snapshot` |
| 复制分支文件 / 批量下载 | `export` |
| 删除远端仓库/分支、探测、打开、移除、刷新 | 无任务，直接执行 |

### J2. 传输路径

- `relay`：GitHub 目标，经 OneDrive + 替身；APP 不直连目标仓库。
- `git`：直接执行 `git pull --ff-only` / `git push`，使用仓库自己的 remote/upstream；
- 非 GitHub remote 永远回退 git；relay 只支持 GitHub；
- 传输路径是执行细节，不改变 D/G/P 操作的前置条件与结果。

### J3. 并发

- 引擎同时推进的任务数上限由设置 `advanced.maxConcurrentTasks` 控制，默认 10，范围 1–100；
- 调度是**有条件 FIFO**：从队首向后找第一个“所属对象没有正在运行任务”的任务；
- 同一对象（`objectId`）严格串行；不同对象可并发；
- 没有 `objectId` 的任务（clone、下载、doctor）彼此独立；
- 批量操作因此可以跨库并发，但同一库不会并发；
- 调低上限不取消在飞任务，只阻止新任务启动。

### J4. 草稿取消、失败与重试

- **草稿任务可以取消**：仅限仍在队列中、`state=draft` 且 `dispatchedAt=null` 的任务（新任务还没被引擎开始执行）；
- 任务一旦被引擎开始执行（packing/uploading/dispatching…），即使还没派发也不能取消；派发后同样不可撤销；
- 批量操作产生的排队任务因此可以在真正执行前逐个取消，或一次取消所有草稿；
- 任务失败/无效可由用户重试；
- 批量跳过不是失败，记录原因即可；
- 操作失败不得静默回滚或删除用户磁盘上的内容（除 clone 失败清理自己的占位目录）。

## J. 变更控制

1. 新增/删除/改变操作 → 先改本文 C 矩阵与对应 R/G/D/P/B 小节；
2. GUI 调整（按钮位置、菜单分组、批量选择方式）不需要改本文，除非改变了操作可用性或输入输出；
3. 新增对象类型或 `.yic` 字段 → 必须在本部分定义，并同步核心类型、GUI、测试；
4. 决策记录只作参考；与本文冲突时以本文为准。

---

# 第二部分：替身契约（原 `RELAY.md`）

> 这一部分定义 GitHub Actions 上的替身（relay）形态、输入输出、任务类型与错误分类。它与第一部分的“操作到任务”的映射配套使用。

## 0. 定位

| 属性 | 值 |
|---|---|
| 是什么 | 一个 GitHub 仓库 + 一个 workflow + 一份**零依赖** Node 脚本 |
| 何时运行 | **只在被 `workflow_dispatch` 唤起时**，跑完即消失 |
| 能做 | `push` / `fetch` / `snapshot` / `export` / `download` / `doctor` |
| 不能做 | 不 build、不执行目标仓库里的任何代码、不认识的任务拒绝执行 |

**边界原则**：所有策略在 APP，替身只回答“这一件事做成了没有”。

## 1. 仓库形态

```text
<relay-repo>/
├── .github/workflows/yic.yml
└── relay/
    ├── main.mjs          入口：解析输入、校验、分发
    ├── crypto.mjs        解封 YIC_KEY
    ├── od.mjs            Graph 读写（上传会话 / 区间下载）
    ├── git.mjs           git 操作的薄封装
    └── kinds/
        ├── push.mjs
        ├── fetch.mjs
        ├── snapshot.mjs
        ├── export.mjs
        ├── download.mjs
        └── doctor.mjs
```

**零依赖**：只用 Node 内置模块（`node:crypto`、`node:fs`、`node:child_process`）+ 全局 `fetch`。不引入任何 npm 包——替身跑在别人看不见的地方，少一个依赖就少一个投毒面。

**打包格式**：tar（系统 `tar`；Windows 10+ 的 `bsdtar` 与 runner 的 GNU tar 行为一致）。

## 2. 触发与输入

```yaml
name: yic
run-name: yic ${{ inputs.txn }}
on:
  workflow_dispatch:
    inputs:
      txn:
        description: 'task transaction id (correlation only)'
        required: false
        type: string
      task:
        description: 'task manifest (json)'
        required: true
        type: string
permissions:
  contents: read
jobs:
  relay:
    runs-on: ubuntu-latest
    timeout-minutes: 350
    steps:
      - uses: actions/checkout@v5
      - run: node relay/main.mjs
        env:
          YIC_TASK: ${{ inputs.task }}
          YIC_KEY: ${{ secrets.YIC_KEY }}
```

`timeout-minutes` 必须放在 job 下，不能放在 workflow 顶层。`actions/checkout@v5` 使用 Node 24 runtime；`@v4` 在 GitHub-hosted runner 上会触发 Node.js 20 弃用提示。

**为什么有两个输入**：`task` 仍用一个 JSON blob 承载整份清单，替身接口不随任务字段变化；`txn` 只用于 run 标题与兜底对账关联，**不携带 manifest**。run 标题和 Actions 日志同属公开面，因此 `run-name` 只能引用 `inputs.txn`，绝不能引用 `inputs.task`（OPERATIONS §8）。APP 对已部署 v2 替身不发送 `txn`，重新部署到 v3 后才启用标题关联。

## 3. manifest

`YIC_TASK` 就是这份 JSON。

| 字段 | 必填 | 说明 |
|---|---|---|
| `schema` | ✓ | 整数。替身不认识就拒绝执行 |
| `txn` | ✓ | 任务标识，也是 OD 上的文件名 |
| `kind` | ✓ | `push` / `fetch` / `snapshot` / `export` / `download` / `doctor` |
| `target.url` | ✓* | HTTPS 地址，`https://github.com/owner/repo.git`；`download`/`doctor` 可为 `null` |
| `target.ref` | ✓* | 如 `refs/heads/main`；`download`/`doctor` 可为 `null` |
| `base` | | 基点 SHA。`null` 表示全量 |
| `depth` | | 供 `push` 使用：从 base 到本地 HEAD 的提交数 + 1 |
| `credential` | | 目标仓库凭据的**密文**。公开库拉取为 `null` |
| `od.token` | ✓ | OD 短期凭据的**密文** |
| `od.in` / `od.out` | ✓ | 包在 AppFolder 内的路径 |
| `package.sha256` | | 上行任务的包哈希，替身据此校验 |
| `author` | | `{name, email}`，发布类任务用 |
| `options` | | `{force, message, mode, created_at}` 等 |

## 4. 任务类型

### 4.1 push（上行）

**方向**：APP → 替身（任务包走 OD）。

```text
1. 下载 od.in → 校验 package.sha256 → 解包 → 读 manifest
2. 解封 credential 与 od.token
3. git init --bare work && git remote add origin <url>
4. 取基点：git fetch --depth=<depth> +<ref> 到包含 base 的深度
5. git fetch <bundle> <bundle-head>:refs/yic/push
6. 推送：git push --force-with-lease=<ref>:<base> origin <sha>:<ref>
7. 结束：不写 OD，成败体现在 run 的 conclusion 与一行日志
```

**为什么要第 4 步**：区间 bundle 记录了基点作为前置条件，接收端必须已有该对象；替身每次都是全新环境，所以要先浅取到基点。`depth` 由 APP 算好放进 manifest。浅取失败时降级为完整 fetch 该 ref。

**为什么用 `--force-with-lease`**：远端若在预检之后又被推过，这次推送会失败而不是覆盖。预检只是省成本，正确性靠这一行。

### 4.2 fetch（下行）

**方向**：替身 → APP（结果包走 OD）。**没有任务包**，参数全在 manifest 里。

```text
1. 解封 credential 与 od.token
2. git clone --bare <url> work
3. 若 base 非空且对象存在：
     git bundle create out.bundle ^<base> <ref>
   否则：
     git bundle create out.bundle <ref>     ← 全量
4. 打包 out.tar（bundle + status.json + log.txt）
5. 上传到 od.out
```

### 4.3 snapshot（上行）

**方向**：APP → 替身（任务包内含文件快照）。

```text
1. 取包、校验、解包 → files/ + manifest
2. 目标为空库 → git init，建 orphan 分支
   否则 → git clone --depth=1 --branch <ref> <url> work
3. mode=mirror  → 清空工作树，再放入快照（快照即真理）
   mode=overlay → 直接覆盖/新增，其余保留
4. git add -A
5. git -c user.name=… -c user.email=… commit
6. 推送（force 见 options.force）
```

**确定性提交**：author / committer 与日期全部取自 `manifest.author` 与 `options.created_at`，**不用当前时间**。同一份快照重跑得到同一个 SHA，重发不会产生重复提交。

### 4.4 export（下行）

**方向**：替身 → APP（结果包走 OD）。

```text
1. 解封 credential 与 od.token
2. git clone --bare <url> work
3. git archive --format=tar <ref> -o files.tar
4. 打包 out.tar（files.tar + status.json + log.txt）
5. 上传到 od.out
```

### 4.5 download（下行）

**方向**：替身 → APP（结果包走 OD）。**通用的单文件取回**，与 git 无关。

```text
1. 解封 od.token
2. fetch options.url（仅 https；上限 4 GiB；60s 无数据超时，不是总时长）
3. payload/file.bin = 响应体
4. 打包 out.tar（file.bin + status.json + log.txt）
5. 上传到 od.out
```

- `target` 为 `null`；不校验 git 目标。
- 失败分类：非 2xx / 空响应 → `target_not_found`；超限或非 https → `internal`；网络异常/断流 → `network`。
- APP 侧只负责把 `payload/file.bin` 写到任务给定的 `destination`（先写 `.part` 再 rename）。

### 4.6 doctor（自检，下行）

**方向**：替身 → APP（结果包走 OD）。

```text
1. 解封 od.token，检查 YIC_KEY 能否打开密文
2. 检查 Node >= 20、git、tar 可用
3. 检查 manifest schema 是否匹配
4. payload/doctor.json = 每个检查项的 ok/detail
5. 打包并上传到 od.out
```

- 不接触目标仓库；
- `status.ok` 只有在所有检查项通过时为 true；报告本身总会随包回传，便于 APP 显示失败项。

## 5. 凭据与密钥

| 项 | 说明 |
|---|---|
| `YIC_KEY` | 替身仓库唯一的长期 secret，32 字节 |
| 每个任务的密文 | 目标仓库凭据 + OD 短期凭据，各自独立封装 |
| 算法 | **ChaCha20-Poly1305**，12 字节 nonce 前置，base64 输出 |

Node 内置 `crypto` 直接支持该算法，不需要 libsodium。密文只对持有 `YIC_KEY` 的一方有意义——**因此替身实例必须是用户自己的仓库**，用别人的替身等于把凭据交给对方。

## 6. 输出与状态

**核心规则：上行任务不论成败都不写 OD。**每个任务因此严格只有一次 OD 传输（D36），方向由任务类型决定。

| 方向 | 成功 | 失败 |
|---|---|---|
| **上行**（push / snapshot） | 不写 OD，结果就是远端 ref | 不写 OD，只记一行日志 |
| **下行**（fetch / export / download / doctor） | 写结果包 | 写一个只有 status 与 log 的小包（方向相同，不是额外传输） |

**上行失败时 APP 怎么知道原因**：不靠回传，靠两条现成信息——

- 远端 ref 变了 → 判为 `non_fast_forward`（被别人的推送抢先）
- 远端 ref 没变 → 判为 `auth` 或 `internal`

其余细节只能去 GitHub 的 run 页面看。这个取舍是有意的：为一个少数路径引入双向传输，会破坏“一次传输”的不变量。

**status.json**（只出现在下行任务的结果包里）：

```json
{
  "txn": "20261120T080000-a3f9c1",
  "ok": true,
  "phase": "done",
  "error_class": null,
  "message": null,
  "sha": "9f2c…",
  "bytes": 13002342,
  "started_at": "…",
  "finished_at": "…"
}
```

- `phase`：`download` / `exec` / `upload` / `done`

## 7. 错误分类

替身只报**类别**，不报细节；细节进结果包，文案由 APP 决定。

| error_class | 含义 | APP 侧对应动作 |
|---|---|---|
| `auth` | 凭据无效或权限不足 | 换凭据 / 重新授权 |
| `target_not_found` | 仓库或分支不存在 | 检查地址 |
| `non_fast_forward` | 远端已变，推送被拒 | 先拉取 |
| `package_corrupt` | 哈希不符或解包失败 | 重发 |
| `od_error` | OD 读写失败 | 重试 |
| `unsupported_schema` | 版本不认识 | 重新部署替身 |
| `unsupported_kind` | 类型不认识 | 重新部署替身 |
| `timeout` | 触及时限 | 拆分任务 |
| `internal` | 其它 | 导出日志 |

## 8. 日志纪律

Actions 日志**只允许**出现：任务标识、任务类型、字节数、耗时、错误类别。

- 不打印文件名、路径、提交信息、凭据（哪怕是密文）。
- run 标题与 Actions 日志同属公开面：`run-name` 只能放任务标识 `txn`，不得引用 manifest。
- 详细诊断写进结果包。
- 理由：替身库可能是公开的，日志也公开。

## 9. 版本与拒绝

- 替身在仓库里按 tag / commit sha 锁定版本，APP 记录“该替身支持的最高 schema”。
- 遇到不认识的 `schema` 或 `kind`：**拒绝执行并回传 `unsupported_*`**，不猜、不降级。

## 10. 限额

| 项 | 值 | 影响 |
|---|---|---|
| 单 job | 6 小时（`timeout-minutes: 350` 留余量） | 大库全量克隆要算账 |
| OD AppFolder | 5GB | 单包上限由此而来 |
| GitHub 单文件 | 100MB | APP 侧预检，替身不负责 |
| dispatch 输入 | 10 个输入键 | 本设计只用 1 个 |

## 11. 部署（由 APP 完成，用户不接触）

部署是**后台异步任务**，不是阻塞式模态操作；开始后立即返回，界面显示分段进度条，用户可以继续切换账号或做别的事。部署始终绑定**发起时的账号**（D85），切换账号不会改变它的目标，也不会被部署阻塞。

1. **准备**：读取模板、权限和账号信息
2. **建库**：在用户账号下建仓库（公开或私有）
3. **注入**：推入 workflow 与 `relay/` 代码，锁定版本
4. **配密**：写入唯一 secret `YIC_KEY`
5. **自检**：发一个自检任务，确认整条链路通

各阶段的进度通过 `RelayDeployJob` 推给 GUI；失败时保留当前阶段、错误类别与消息。同一账号同一时间只允许一个部署，不同账号可以各自独立部署。部署状态不跨 APP 重启保存（重启后需要重新部署）。

### 11.1 单独自检

设置页的「自检」同样是**后台异步任务**（D91）：立即返回 `RelaySelfCheckJob`，不占用全局忙碌锁，也不阻塞账号切换。doctor 任务始终绑定发起时的账号；同一账号重复点击返回现有 job，不同账号可同时自检。结果写回该账号的 `relay.lastSelfCheck`，因此账号切走后完成的自检不会写到别的账号上。

## 12. 明确不做

- 不解析目标仓库的内容，不 build，不运行 hooks（`core.hooksPath` 指向空）
- 不主动取任务、不轮询、不缓存任何跨任务状态
- 不重试：失败就报，重试由 APP 决定
- 不处理 LFS、submodule、partial clone、浅克隆的仓库

## 13. 已定的取舍

1. **上行失败不回传原因**（D60）：只在 run 的日志里记一行错误类别，不写 OD。APP 通过比对远端 ref 推断原因，其余去 run 页面看。
2. **`depth` 浅取基点不在纸上验证**：先按这个方案实现，等 APP 跑起来、真实使用后再看是否需要调整。所有实测都推迟到实际使用阶段。
3. **替身不负责并发**：并发上限由 APP 引擎控制（J3）；替身每次运行仍是独立的一次性执行体。
