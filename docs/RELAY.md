# 替身定义 v0.1

> 替身是本产品在 GitHub Actions 上的执行体。本文定义它的**形态、输入输出、四个任务类型的执行步骤、错误分类**。
> 决策依据见 [`DECISIONS.md`](DECISIONS.md)，整体结构见 [`DESIGN.md`](DESIGN.md) 第 7 章。

---

## 0. 定位

| 属性 | 值 |
|---|---|
| 是什么 | 一个 GitHub 仓库 + 一个 workflow + 一份**零依赖** Node 脚本 |
| 何时运行 | **只在被 `workflow_dispatch` 唤起时**，跑完即消失 |
| 能做 | 四个任务类型：`push` / `fetch` / `snapshot` / `export` |
| 不能做 | 不 build、不执行目标仓库里的任何代码、不认识的任务拒绝执行 |

**边界原则**：所有策略在 APP，替身只回答"这一件事做成了没有"。

---

## 1. 仓库形态

```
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
        └── export.mjs
```

**零依赖**：只用 Node 内置模块（`node:crypto`、`node:fs`、`node:child_process`）+ 全局 `fetch`。不引入任何 npm 包——替身跑在别人看不见的地方，少一个依赖就少一个投毒面。

**打包格式**：tar（系统 `tar`；Windows 10+ 的 `bsdtar` 与 runner 的 GNU tar 行为一致）。早期设计里的 zip 已按 BUILD P1 统一为 tar。

---

## 2. 触发与输入

```yaml
name: yic
on:
  workflow_dispatch:
    inputs:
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

`timeout-minutes` must be under the job, not at the workflow top level; a top-level
`timeout-minutes` makes the workflow invalid. `actions/checkout@v5` runs on the
Node 24 action runtime; `@v4` triggers the "Node.js 20 is deprecated" annotation
on GitHub-hosted runners. Replace an already-deployed relay with 设置 → 替身 →
升级 so the repo picks up this workflow.

**为什么只有一个输入**：`workflow_dispatch` 的输入必须在 workflow 里声明，每加一个字段就要改 workflow 文件。用一个 JSON blob 承载整份清单，替身的接口就不会随任务字段变化而变化。

---

## 3. manifest

`YIC_TASK` 就是这份 JSON。

| 字段 | 必填 | 说明 |
|---|---|---|
| `schema` | ✓ | 整数。替身不认识就拒绝执行 |
| `txn` | ✓ | 任务标识，也是 OD 上的文件名 |
| `kind` | ✓ | `push` / `fetch` / `snapshot` / `export` |
| `target.url` | ✓ | HTTPS 地址，`https://github.com/owner/repo.git` |
| `target.ref` | ✓ | 如 `refs/heads/main` |
| `base` | | 基点 SHA。`null` 表示全量 |
| `depth` | | 供 `push` 使用：从 base 到本地 HEAD 的提交数 + 1 |
| `credential` | | 目标仓库凭据的**密文**。公开库拉取为 `null` |
| `od.token` | ✓ | OD 短期凭据的**密文** |
| `od.in` / `od.out` | ✓ | 包在 AppFolder 内的路径 |
| `package.sha256` | | 上行任务的包哈希，替身据此校验 |
| `author` | | `{name, email}`，发布类任务用 |
| `options` | | `{force, message, mode, created_at}` |

---

## 4. 任务类型

### 4.1 push（上行）

**方向**：APP → 替身（任务包走 OD）。

```
1. 下载 od.in → 校验 package.sha256 → 解包 → 读 manifest
2. 解封 credential 与 od.token
3. git init --bare work && git remote add origin <url>
4. 取基点：git clone --depth=<depth> 或 fetch 到包含 base 的深度
5. git fetch <bundle> refs/heads/<b>:refs/heads/<b>
6. 推送：git push origin <ref> --force-with-lease=<ref>:<base>
7. 结束：**不写 OD**，成败只体现在 run 的 conclusion 与一行日志
```

**为什么要第 4 步**：区间 bundle 记录了基点作为前置条件，接收端必须已有该对象。替身每次都是全新环境，所以要先浅取到基点。`depth` 由 APP 算好放进 manifest——app 知道 `base..HEAD` 有多少个提交，替身不需要自己想。

**为什么用 `--force-with-lease`**：远端若在预检之后又被推过，这次推送会失败而不是覆盖。预检只是省成本，正确性靠这一行。

### 4.2 fetch（下行）

**方向**：替身 → APP（结果包走 OD）。**没有任务包**，参数全在 manifest 里。

```
1. 解封 credential 与 od.token
2. git clone --bare <url> work        （runner 上很快，成本在这里不在流量）
3. 若 base 非空且对象存在：
     git bundle create out.bundle ^<base> <ref>
   否则：
     git bundle create out.bundle <ref>     ← 全量
4. 打包 out.tar（bundle + status.json + log.txt）
5. 上传到 od.out
```

### 4.3 snapshot（上行）

**方向**：APP → 替身（任务包内含文件快照）。

```
1. 取包、校验、解包 → files/ + manifest
2. 目标为空库 → git init，建 orphan 分支
   否则 → git clone --depth=1 --branch <ref> <url> work
3. mode=mirror  → 清空工作树，再放入快照（快照即真理）
   mode=overlay → 直接覆盖/新增，其余保留
4. git add -A
5. git -c user.name=… -c user.email=… commit
6. 推送（force 见 options.force）
```

**确定性提交**：author / committer 与日期全部取自 `manifest.author` 与 `options.created_at`，**不用当前时间**。这样同一份快照重跑会得到同一个 SHA，重发不会产生重复提交。

### 4.4 export（下行）

**方向**：替身 → APP（结果包走 OD）。

```
1. 解封 credential 与 od.token
2. git clone --bare <url> work
3. git archive --format=tar <ref> -o files.tar
4. 打包 out.tar（files.tar + status.json + log.txt）
5. 上传到 od.out
```

### 4.5 download（下行）

**方向**：替身 → APP（结果包走 OD）。**通用的单文件取回**，与 git 无关。

```
1. 解封 od.token
2. fetch options.url（仅 https；上限 4 GiB；60s **无数据**超时，不是总时长）
3. payload/file.bin = 响应体
4. 打包 out.tar（file.bin + status.json + log.txt）
5. 上传到 od.out
```

- `target` 为 `null`（和其它 kind 不同，不校验 git 目标）。
- 失败分类：非 2xx / 空响应 → `target_not_found`；超限或非 https → `internal`；网络异常/断流 → `network`。
- **新增 kind 时必须同时改两处**：`KIND_MODULES`（分发）与 `DOWNLINK_KINDS` / `UPLINK_KINDS`（manifest 校验）。只改前者会得到 `unsupported_kind: task kind is not supported by this relay`，因为校验用的是 `KNOWN_KINDS`。
- APP 侧只负责把 `payload/file.bin` 写到任务给的 `destination`（先写 `.part` 再 rename）。
- 第一个调用方是头像缓存（D68），但这个 kind 本身不认识"头像"。
---

## 5. 凭据与密钥

| 项 | 说明 |
|---|---|
| `YIC_KEY` | 替身仓库唯一的长期 secret，32 字节 |
| 每个任务的密文 | 目标仓库凭据 + OD 短期凭据，各自独立封装 |
| 算法 | **ChaCha20-Poly1305**，12 字节 nonce 前置，base64 输出 |

Node 内置 `crypto` 直接支持该算法，不需要 libsodium。密文只对持有 `YIC_KEY` 的一方有意义——**因此替身实例必须是用户自己的仓库**，用别人的替身等于把凭据交给对方。

---

## 6. 输出与状态

**核心规则：上行任务不论成败都不写 OD。** 每个任务因此严格只有一次 OD 传输（D36），方向由任务类型决定。

| 方向 | 成功 | 失败 |
|---|---|---|
| **上行**（push / snapshot） | 不写 OD，结果就是远端 ref | **不写 OD**，只记一行日志 |
| **下行**（fetch / export） | 写结果包 | 写一个只有 status 与 log 的小包（方向相同，不是额外传输） |

**上行失败时 APP 怎么知道原因**：不靠回传，靠两条现成信息——

- 远端 ref 变了 → 判为 `non_fast_forward`（被别人的推送抢先）
- 远端 ref 没变 → 判为 `auth` 或 `internal`

其余细节只能去 GitHub 的 run 页面看。这个取舍是有意的：为一个少数路径引入双向传输，会把"一次传输"这条最省事的不变量破坏掉。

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

---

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

---

## 8. 日志纪律

Actions 日志**只允许**出现：任务标识、任务类型、字节数、耗时、错误类别。

- 不打印文件名、路径、提交信息、凭据（哪怕是密文）。
- 详细诊断写进结果包。
- 理由：替身库可能是公开的，日志也公开。

---

## 9. 版本与拒绝

- 替身在仓库里按 tag / commit sha 锁定版本，APP 记录"该替身支持的最高 schema"。
- 遇到不认识的 `schema` 或 `kind`：**拒绝执行并回传 `unsupported_*`**，不猜、不降级。

---

## 10. 限额

| 项 | 值 | 影响 |
|---|---|---|
| 单 job | 6 小时（`timeout-minutes: 350` 留余量） | 大库全量克隆要算账 |
| OD AppFolder | 5GB | 单包上限由此而来 |
| GitHub 单文件 | 100MB | APP 侧预检，替身不负责 |
| dispatch 输入 | 10 个输入键 | 本设计只用 1 个 |

---

## 11. 部署（由 APP 完成，用户不接触）

1. **建库**：在用户账号下建仓库（公开或私有）
2. **注入**：推入 workflow 与 `relay/` 代码，锁定版本
3. **配密**：写入唯一 secret `YIC_KEY`
4. **自检**：发一个自检任务，确认整条链路通

---

## 12. 明确不做

- 不解析目标仓库的内容，不 build，不运行 hooks（`core.hooksPath` 指向空）
- 不主动取任务、不轮询、不缓存任何跨任务状态
- 不重试：失败就报，重试由 APP 决定
- 不处理 LFS、submodule、partial clone、浅克隆的仓库

---

## 13. 已定的取舍

1. **上行失败不回传原因**（D60）：只在 run 的日志里记一行错误类别，不写 OD。APP 通过比对远端 ref 推断原因，其余去 run 页面看。
2. **`depth` 浅取基点不在纸上验证**：先按这个方案实现，等 APP 跑起来、真实使用后再看是否需要调整。所有实测都推迟到实际使用阶段。
