# GitHub 令牌与权限

> 本文是**事实参考**，不是设计文档。它回答"一个 PAT 到底能做什么、不能做什么"，并标出本产品受它影响的地方。
> 凡是标 **⚠️ 需实测** 的，是文档没有明说或我们没验证过的。

---

## 0. 为什么单列一份

设计过程中出现过三个认知偏差，它们直接影响过产品决策：

| 曾经的认知 | 实际 |
|---|---|
| "PAT 权限再大也只能操作自己账号下的仓库" | **能力上不止**：用户能访问的组织仓库、被邀请协作的仓库，PAT 都能操作。只是**列表**默认按 `affiliation` 过滤 |
| "一个账号 = 一份 PAT" | 一个账号可以有**多份** PAT，各自覆盖不同权限（D43 已按此设计） |
| "权限不足时逐项提示缺哪几项" | classic PAT 能从响应头枚举 scope；**fine-grained PAT 无法枚举**，只能试探性调用 |

第三条最实际：它决定了"权限检查"这个功能对 fine-grained 用户只能给出**未验证**，不能给出确定结论。

---

## 1. 令牌代表"一个用户"

不是"一个账号的仓库集合"。

```
PAT ──▶ 某个用户 ──▶ 该用户能访问的一切
                      ├─ 自己的仓库
                      ├─ 组织的仓库（受组织策略约束）
                      └─ 别人邀请他协作的仓库
```

所以"这个 PAT 能推哪些仓库"的答案是：**该用户有写权限的全部仓库**，不只是他名下那些。

---

## 2. 能力 ≠ 可见

`GET /user/repos` 的 `affiliation` 参数决定列出哪些：

| `affiliation` | 列出 |
|---|---|
| `owner` | 仅自己名下的 |
| `collaborator` | 仅受邀协作的 |
| `organization_member` | 仅组织的 |
| 默认（不传） | 三者全要 |

**本产品的选择**：显式传 `affiliation=owner`。

理由不是"只能操作自己的"（那是错的），而是**唯一性**：owner 唯一，一个仓库只属于一个账号，所以仓库与 profile 是**一对一**。一旦把 `collaborator` 也算进来，同一个仓库会同时出现在你的两个 profile 下，界面立刻要处理"这条到底以哪个身份操作"。

---

## 3. 两种令牌，两套权限模型

| | classic PAT | fine-grained PAT |
|---|---|---|
| 权限粒度 | 十几个**粗粒度 scope** | 几十个**细粒度 permission**（按资源 × 读写） |
| 作用仓库 | 跟随用户，无法限制到具体仓库 | **必须先选**：全部仓库 / 仅选定仓库 |
| 有效期 | 可设永久（GitHub 会提醒） | **必须设**，最长约一年 |
| 权限可枚举 | ✅ 响应头 `x-oauth-scopes` | ❌ **不可枚举**，只能试探 |
| 组织策略 | 组织可禁用 classic PAT | 组织可限制有效期、要求审批 |
| 趋势 | GitHub 在推动迁出 | 官方推荐方向 |

> GitHub 2026-10 的 changelog 明确写着这些改动的目的之一是 "help developers move off of classic PATs"。classic 短期内不会消失，但长期应视为过渡形态。

---

## 4. 产品动作 → 需要的权限

| 产品动作 | classic scope | fine-grained permission |
|---|---|---|
| 识别账号名（`GET /user`） | **不需要任何 scope** | **不需要** |
| 列出账号名下仓库（`/user/repos`） | `repo`（含私有）/ `public_repo`（仅公开） | Metadata: read（所有 token 强制自带） |
| 拉取私有仓库 | `repo` | Contents: read |
| 拉取公开仓库 | 不需要 | 不需要 |
| 推送（只改普通文件） | `repo` / `public_repo` | Contents: write |
| **推送（改动 `.github/workflows/**`）** | `repo` **+ `workflow`** | Contents: write **+ Workflows: write** |
| 派发 workflow（`workflow_dispatch`） | `repo` / `public_repo` ⚠️ 需实测 | Actions: write |
| 查 run 状态 / 日志 | `repo` | Actions: read |
| 写替身库 secret | `repo` | Secrets: write |
| 建库（`POST /user/repos`） | `repo` / `public_repo` | **Repository creation: write**（2026-10 新增；此前是 Administration: write） |
| 删库 | **`delete_repo`**（独立 scope） | Administration: write |
| 删远端分支 | `repo` | Contents: write |

### 最省事与最小权限

| 目标 | 组合 |
|---|---|
| **一份搞定** | classic PAT，勾 `repo` + `workflow`（要删库再加 `delete_repo`） |
| **最小权限** | fine-grained：Metadata(读) + Contents(读写) + Workflows(写) + Actions(读写) + Secrets(写) + Repository creation(写) |

---

## 5. 五个必须知道的坑

**① `workflow` 是最容易被漏的一个。**

只要一次推送**改动到 `.github/workflows/` 下的文件**，目标凭据就必须覆盖 workflow。本产品部署替身时正是往替身库里推 workflow 文件——少了这一项，部署会失败在一个看起来很奇怪的地方。

对普通仓库同样适用：你的本地提交如果改了工作流文件，推送就会因为目标账号的 PAT 缺这一项而被拒。

**② fine-grained 的"仅选定仓库"会静默收窄一切。**

它不只是限制能推哪些仓库——新建的仓库不会自动包含在内。本产品"发布时顺带建库"的动作，建出来的库可能不在这份 token 的范围内，随后立刻推不上去。

**③ 权限不可枚举（fine-grained）。**

我们的"逐项权限检查"对 classic 可以给出确定答案（读响应头）；对 fine-grained 只能**试探**——发一个最小的真实请求看是否 403。副作用是要么有写操作风险，要么只能标"未验证"。

**④ `delete_repo` 在 classic 里是独立 scope。**

它有专门的授权开关，很多人不会勾。所以"删除远端仓库"这个功能的可用性，和"推送"完全解耦——不能因为能推就以为能删。

**⑤ 组织策略可以在你之外加限制。**

组织可以禁用 classic PAT、限制 fine-grained 的有效期、要求管理员审批。用户自己勾了什么不算最终答案。

---

## 6. 对本产品的影响

| 设计点 | 结论 |
|---|---|
| **profile 必须显式添加** | 令牌归属哪个用户是"身份"问题，不能让添加 PAT 悄悄创建身份 |
| **仓库列表 `affiliation=owner`** | 保证 owner 唯一 → 仓库与 profile 一对一，界面才干净 |
| **内部权限项可以比 scope 更细** | classic 一勾就是一大片，内部项只是"检查清单"，不改变 token 实际能力 |
| **逐项检查要区分两类 token** | classic 给确定结论；fine-grained 只能"未验证" |
| **推送失败要能识别 workflow 缺失** | 这是最常见的"看似权限够却推不上去"，错误文案必须点明 |

---

## 7. 待实测 / 待确认

| # | 问题 | 影响 |
|---|---|---|
| 1 | fine-grained 的 `repository_creation: write` 是否已在所有账号类型上可用 | "发布时建库"的成功率 |
| 2 | `public_repo` scope 能否派发公开仓库的 workflow | 决定是否必须勾 `repo` |
| 3 | fine-grained 的 "Secrets: write" 是否允许写**仓库级** secret（而非仅组织级） | 替身部署能否用 fine-grained |
| 4 | 组织的 fine-grained 审批是否会拦截"仅选定仓库"的 token | 企业环境可用性 |

---

## 8. 参考

- [GitHub Changelog：repository_creation 权限（2026-10-13）](https://github.blog/changelog/2026-10-13-github-app-improvements-for-least-privilege-and-management/)
- GitHub REST 文档：*Get the authenticated user*、*List repositories for the authenticated user*、*Create a repository for the authenticated user*、*Create a workflow dispatch event*
