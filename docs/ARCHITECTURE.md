# 技术实现原理

> 本文保留 README 第一版里关于系统结构与一次 push 的完整流程，适合想了解实现细节的读者收藏。
> 功能与操作标准仍以 [OPERATIONS.md](OPERATIONS.md) 为准；完整设计见 [DESIGN.md](DESIGN.md)。

---

## 系统结构

![驿传系统结构：本机 APP、OneDrive AppFolder、替身与目标仓库](assets/readme/architecture.svg)

| 组件 | 位置 | 职责 |
|---|---|---|
| **本机 APP** | Electron 主进程 + 服务内核 | 预检、打包、上传、派发、轮询、对账、索引；长期凭据只在这里 |
| **OneDrive AppFolder** | 你的个人 OneDrive | 只存文件：`in/<txn>.tar` 任务包、`out/<txn>.tar` 结果包 |
| **替身** | 你自己的 GitHub 仓库 + Actions | 被动执行 `push` / `fetch` / `snapshot` / `export` / `download` / `doctor`；零依赖 ESM |
| **目标仓库** | 任意 GitHub 仓库 | 被推 / 被拉；最终结果就是远端 ref |

三条不变量：

| 不变量 | 为什么 |
|---|---|
| **一次任务只有一次 OneDrive 传输** | 上行只传任务包，下行只传结果包；不引入双向同步 |
| **上行不写结果包** | `push` / `snapshot` 的成败由 run 的 conclusion 与远端 ref 共同判定 |
| **状态是派生的** | 不手写状态机；持久化只存输入、最后快照与任务标识 |

---

## 一次 push 的完整流程

```mermaid
sequenceDiagram
    autonumber
    participant APP as 本机 APP
    participant OD as OneDrive AppFolder
    participant R as 替身 · GitHub Actions
    participant T as 目标仓库

    APP->>T: 预检：只读远端 ref
    alt 远端已是本地 HEAD
        APP-->>APP: 直接完成，不派发
    else 分叉，或基点已不在本地
        APP-->>APP: 停下：先拉取
    else 可以推送
        APP->>APP: 生成区间 bundle，算 depth
        APP->>OD: 上传 in/{txn}.tar
        APP->>OD: 确认云端可见
        APP->>R: workflow_dispatch（manifest JSON）
        R->>OD: 下载并校验 sha256
        R->>OD: 取走即删（只删自己的 txn）
        R->>R: 用 YIC_KEY 解封凭据
        R->>T: 浅取到基点，再 fetch bundle
        R->>T: git push（force-with-lease）
        Note over R,OD: 上行不写结果包
        APP->>R: 轮询 run 结论
        APP->>T: 比对远端 ref 是否已是目标 SHA
        APP->>APP: 更新基点，状态变「一致」
    end
```

对应步骤：

1. **预检。** 只读远端 ref：远端已是本地 HEAD → 直接完成；远端有本地没有的提交 → 提示先拉取；记录的基点已不在本地 → 同样停下。预检不产生任务。
2. **生成区间 bundle。** `git bundle create base..HEAD`，同时算出 `depth = rev-list --count base..HEAD + 1`。
3. **组装任务包。** `manifest.json`（schema / txn / kind / target / base / depth / 凭据密文 / OD token 密文 / `package.sha256`）+ `payload/bundle.bundle`，打成 tar。
4. **上传到 `in/<txn>.tar`。** 走 Graph 上传会话分块，并确认云端可见——"写进本地"不算数。
5. **派发。** `workflow_dispatch` 的 `task` 输入承载整份 manifest（JSON），`txn` 只做 run 标题与兜底对账。
6. **替身执行。** 下载包 → 校验 sha256 与包内 manifest → 取走即删 → 用 `YIC_KEY` 解封凭据 → `git init --bare` → 浅取到基点（失败降级完整取）→ fetch bundle → `git push --force-with-lease=<ref>:<base>`。
7. **上行不写结果包。** 成败由 run 的 conclusion 与远端 ref 决定；日志里只留一行类别。
8. **对账。** 轮询 run 状态；run 结束后比对远端 ref 是否已是目标 SHA。变了但不是目标 → `non_fast_forward`（被别人的推送抢先）。
9. **收尾。** 更新本地基点、清理本地包与 OneDrive 上的包，卡片变「一致」。

几个关键取舍：

- **预检不产生任务。** 省掉一次注定失败的传输，也省掉一次 dispatch。
- **bundle 只带区间。** `depth` 由 APP 算好放进 manifest，替身先浅取到基点；浅取失败时降级为完整 fetch。
- **`--force-with-lease` 是正确性防线。** 预检只是省成本；远端若在预检后又被推过，这一行会让推送失败而不是覆盖。
- **上行不写结果包。** 替身结束即结束，APP 用 run 结论和远端 ref 对账；细节只在 GitHub 的 run 页面里。
- **任务标识贯穿始终。** 它也是 OneDrive 上的文件名，例如 `in/20261125T123052-68ba9c.tar`。

---

## 任务的一生与失败恢复

![一个任务的一生：草稿、打包、上传、已派发、在飞、已结束、已应用、完成，以及未发出、跑败、失效三条分支](assets/readme/relay-flow.svg)

git 的失败通常是立即的，这里的失败可能迟到：dispatch 发出后，结论要等 run 结束。所以界面只报**错误类别**，并给**一个动作按钮**：

| 错误类别 | 含义 | 你可以做什么 |
|---|---|---|
| `auth` | 凭据无效或权限不足 | 设置 → 账号：补录或更换 PAT |
| `non_fast_forward` | 远端已变，推送被拒 | 先拉取，再推送 |
| `package_corrupt` | 哈希不符或解包失败 | 重发 |
| `od_error` / `network` | OneDrive 读写或网络失败 | 重试；本地包可复用同一任务标识 |
| `timeout` | 触及时限 | 拆分任务，或等 run 结束后再对账 |
| `unsupported_schema` / `unsupported_kind` | 替身不认识这个任务 | 设置 → 替身：重新部署 |
| `internal` | 其它 | 导出日志，打开 run 页面 |

对账在 **APP 启动、定时巡检、手动刷新** 时运行。每个未完成任务查三个源——OneDrive 上的包、远端 ref、run 状态——落回六种结局之一：

| 结局 | 判据 | 动作 |
|---|---|---|
| 未发出 | 上行：包在 OneDrive 但查不到 run；下行：查不到 run 且无结果包 | 重发或丢弃 |
| 在飞 | run 排队或在跑 | 等待 |
| 跑败 | run 已结束，结论非成功 | 取日志，决定重发或报错 |
| 待应用 | 远端已是目标值，结果未落地 | 拉取并应用 |
| 已完成 | 远端已是目标值，结果已应用 | 清理 |
| 失效 | 基点漂移 / 包损坏 / run 结束但远端未变 / 查不到 run 超过宽限期 | 清理并报告 |

---

## 与 git 的差异

| # | 差异 | 你需要知道什么 |
|---|---|---|
| 1 | 时延 | 一次操作可能几分钟；`push` 返回任务标识，不是最终结果 |
| 2 | 失败可能迟到 | git 的失败是立即的；这里的失败可能几分钟后才回来 |
| 3 | 重复下发是安全的 | 想重来就再发一包，不会被重复执行 |
| 4 | 开始执行后不能取消 | 只有草稿可取消；已派发的只能忽略 |
| 5 | 远端状态要主动探测 | 探测是单独动作，两次动作之间状态不会自己变新 |
| 6 | 中间物可见 | 任务包会短暂存在于你的 OneDrive 上 |
| 7 | 配额约束 | OneDrive 配额，加上 GitHub 单文件 100 MB 与单 job 350 分钟，共同限制任务大小 |
| 8 | 不支持 | LFS、submodule、partial clone、shallow clone、非 GitHub 站点、SSH / deploy key |

---

想查每个按钮的行为，读 [OPERATIONS.md](OPERATIONS.md)；想看完整设计，读 [DESIGN.md](DESIGN.md)。返回 [README](../README.md)。
