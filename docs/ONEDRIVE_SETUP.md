# OneDrive 应用（client id）配置指南

> Yichuan 的 OneDrive 通道只使用 **AppFolder** 权限（D23）：任务包只写进
> `OneDrive/Apps/<应用名>/in|out/`，拿不到你网盘里的其它文件。
>
> **普通用户不需要注册 Azure 应用。** 安装包内置了开发者注册的共享 `client id`（D15，和 Joplin / rclone 的做法一样）：
> 每个用户只需要点「授权 OneDrive」，用自己的**个人 Microsoft 账号**登录，数据就进自己的 OneDrive。
>
> 只有**开发者**（要更换共享应用）才需要走 §1 的注册流程，然后把 GUID 写进源码并重新构建；应用内没有填写 client id 的入口。
>
> 相关文档：[DECISIONS.md](DECISIONS.md)（D15/D16/D17/D23）、[IMPLEMENTATION.md](IMPLEMENTATION.md)（P5/P14/P16）。

---

## 0. 先确认账号类型（很重要）

`Files.ReadWrite.AppFolder` 是**个人 Microsoft 账号（MSA）专属**的委派权限，**不支持工作/学校账号的 OneDrive for Business**。

| 你的 OneDrive | 是否可用 |
|---|---|
| outlook.com / hotmail.com / live.com 等个人账号 | ✅ |
| Microsoft 365 工作/学校账号（OneDrive for Business） | ❌ 当前 v1 不支持（拿不到 AppFolder 权限，需改用 `Files.ReadWrite.All`，属后续迭代） |

所以：**授权时请用个人 Microsoft 账号**。普通用户不需要登录 Azure 门户；注册应用是开发者/自建者的事。

### 0.1 如果门户报 “Microsoft Services” 租户错误（仅自建者）

> 普通用户直接授权即可，不会经过 Azure 门户，可以跳过本节。

典型报错：

```
Selected user account does not exist in tenant 'Microsoft Services' and cannot access
the application '74658136-14ec-4630-ad9b-26e160ff0fc6' in that tenant.
```

这不是 Yichuan 的报错，而是 **Azure 门户本身**的登录错误。原因：纯个人 Microsoft 账号（outlook.com / hotmail / live）如果没有自己的 Entra 租户，会被自动送进微软内部的 **Microsoft Services** 系统租户；该租户**不允许应用注册**，所以拿不到 client id。`74658136-...` 是 Azure 门户自己的应用 ID，与 Yichuan 无关。

清缓存、换浏览器、用无痕窗口**都解决不了**，因为账号确实没有可管理的租户。三条可行路径：

| 方案 | 说明 | 是否需要信用卡 |
|---|---|---|
| **A. 开通免费 Azure 账户** | 用个人账号注册 <https://azure.microsoft.com/free/>，按提示完成验证；过程中会创建你自己的租户，你成为全局管理员。之后门户右上角切到该租户再注册应用 | 需要（仅身份验证，不升级不扣费） |
| **B. 用已有的工作/学校租户** | 如果公司/学校账号能进 Azure 门户且有应用注册权限，就在那个租户里注册应用；**应用注册所在租户与 OneDrive 账号无关**——把「支持的账户类型」设为含个人账号，Yichuan 里仍用个人 OneDrive 授权 | 不需要 |
| **C. Microsoft 365 开发者计划** | 加入 <https://developer.microsoft.com/microsoft-365/dev-program> 可获得免费沙箱租户（含管理员账号），用它注册应用；同样把账户类型设为含个人账号 | 通常不需要 |

> **关于“免费只有 12 个月”**：Azure 免费账户的 `$200 额度 / 30 天` 与“12 个月部分免费服务”指的是 **Azure 资源**，不是租户。Yichuan 不使用任何 Azure 资源，只需要 **Entra 租户里的应用注册 + Microsoft Graph OAuth**，这两项本身免费、没有 12 个月期限；试用到期后**不要升级、也不要删除租户**，应用注册和令牌刷新照常工作（租户在订阅停用后仍保留）。稳妥起见：偶尔登录一次 Entra 门户，别删除目录。
>
> 试用到期后如果 Azure 门户入口提示订阅问题，改用 <https://entra.microsoft.com> 管理应用注册即可（Entra 管理不依赖 Azure 订阅）。另有用户反馈 Entra 定价页的 “Try for free” 可创建不带 Azure 订阅的租户，但可用性因账号/地区而异，不建议作为唯一方案。

无论 A/B/C，最后在 Yichuan 里填的都是**应用注册页的 Application (client) ID**；授权 OneDrive 时登录的仍是你的**个人账号**（方案 B/C 下它与应用所在租户不同也没关系，多租户 + 个人账号的应用允许这样授权）。

> 不要尝试把个人账号“加进 Microsoft Services 租户”——那是微软内部系统租户，无法加入，也无法在其中注册应用。

---

## 1. 注册应用（仅开发者/自建者需要，普通用户跳过）

> 注册应用本身免费，不需要 Azure 订阅；个人账号首次登录 [Azure 门户](https://portal.azure.com) 会创建一个默认目录，直接用即可。
> 注册好后把 GUID 写进 `app/src/core/config/builtin.ts` 的 `BUILTIN_OD_CLIENT_ID`，重新构建/打包即可；**不要在运行时配置**（应用已不提供该入口，config/环境变量也会被覆盖）。

1. 打开 <https://portal.azure.com>，用**个人 Microsoft 账号**登录。
2. 顶部搜索 **Microsoft Entra ID**（旧名 Azure Active Directory）→ 左侧 **应用注册（App registrations）** → **新注册（New registration）**。
3. 按下表填写：

   | 字段 | 填什么 |
   |---|---|
   | 名称（Name） | `Yichuan`（随意；AppFolder 会出现在 OneDrive 的 `Apps/` 下，建议之后不要频繁改名） |
   | 支持的账户类型 | **任何组织目录中的账户和个人 Microsoft 账户**（Multitenant + personal；与代码里的 `common` 租户一致） |
   | 重定向 URI 平台 | **移动和桌面应用程序 / Mobile and desktop applications** |
   | 重定向 URI | `http://localhost/callback` |

   > 不要填 `127.0.0.1`：Azure 门户不允许用文本框添加 `http://127.0.0.1` 形式的重定向 URI（只能在清单里改），
   > 而 **`localhost` 的回环地址会忽略端口**（RFC 8252），所以 Yichuan 每次随机选端口也能匹配。
   > 路径必须正好是 `/callback`；不要多写端口。

4. 点 **注册（Register）**。
5. 在应用的 **概述（Overview）** 页复制 **应用程序(客户端) ID / Application (client) ID**——一个 GUID，形如
   `12345678-1234-1234-1234-123456789abc`。**这就是 Yichuan 需要的 client id。**
   - 不需要创建 **客户端密码（client secret）**。Yichuan 是公开客户端，用 PKCE，不持有 secret。
   - client id 不是机密，但也不要把它和 refresh token 一起外传。

---

## 2. 配置认证与权限

### 2.1 认证（Authentication）

应用页 → **身份验证（Authentication）**：

- 确认「平台」里有 **移动和桌面应用程序**，其中包含 `http://localhost/callback`；
- 把 **允许公共客户端流（Allow public client flows）** 设为 **是**（Yes）——桌面端 PKCE 需要；
- 隐式授权（Implicit grant）两项都**不用**勾。

### 2.2 API 权限（API permissions）

应用页 → **API 权限（API permissions）** → **添加权限（Add a permission）** → **Microsoft Graph** → **委派权限（Delegated permissions）**，添加：

| 权限 | 用途 |
|---|---|
| `Files.ReadWrite.AppFolder` | 读写应用自己的 AppFolder（唯一的数据权限） |
| `User.Read` | 设置页显示已授权账号（Graph `/me`）；缺它授权会报 403 |
| `offline_access` | 拿 refresh token，长期免登录（令牌仍由本机系统凭据库加密保存） |

> `offline_access` 如果在列表里找不到，属于正常：它会在授权请求里自动带上，用户同意页会出现。
>
> 个人账号在首次授权时逐项同意即可；**不需要**「代表组织授予管理员同意」。工作/学校账号即使做了管理员同意，`Files.ReadWrite.AppFolder` 仍不可用（见 §0）。

---

## 3. 在 Yichuan 里授权

### 3.1 普通用户：直接授权

1. 启动 Yichuan（`yichuan.bat` 默认即 dev 模式，或 `cd app && npm run dev`）。
2. **设置 → OneDrive** → 直接点 **授权 OneDrive**（APP 已内置共享 client id，无需填写）。
3. 系统浏览器打开 Microsoft 登录页：
   - 用**个人 Microsoft 账号**登录并同意权限（未验证应用会提示「此应用未经验证」，点继续即可）；
   - 页面显示「授权成功」后回到 Yichuan，设置里应出现 **已授权账号** 和存储用量。

### 3.2 自建者：更换内置 client id

1. 把 §1 的 GUID 写入 `app/src/core/config/builtin.ts`：

   ```ts
   export const BUILTIN_OD_CLIENT_ID = '<你的 GUID>'
   ```

2. 重新构建 / 打包（`npm run build` 或 `npm run dist`）。
3. 应用内**没有**填写 client id 的入口，也不需要改 `config.json`；启动时会强制使用源码里的值。
4. 已经授权过的用户如果换了应用注册，需要先「退出登录」再重新授权。

---

## 4. 授权之后会发生什么

- 长期 refresh token 由 Electron `safeStorage`（Windows DPAPI）加密后写入本机密钥库，配置文件里看不到明文。
- 每次任务前，APP 用 refresh token 换一个短期 access token，**加密后**随任务 manifest 发给替身（D13/D4）；替身拿不到你的长期凭据。
- 任务包只出现在 `OneDrive/Apps/Yichuan/in/`，结果包在 `out/`；任务结束后自动删除自己的包。
- 应用只能碰 AppFolder，看不到你网盘里的其它文件；随时可在 <https://account.microsoft.com/privacy> 撤销授权。

---

## 5. 排错

| 现象 | 原因与处理 |
|---|---|
| 门户登录就报 `tenant 'Microsoft Services'` / `74658136-...` | **仅自建者会遇到**：个人账号没有自己的 Entra 租户，被送进微软内部系统租户；按 §0.1 建/换租户，清缓存无效 |
| `AADSTS50011: redirect URI mismatch` | 重定向 URI 必须正好是 `http://localhost/callback`，且加在 **移动和桌面应用程序** 平台下；不要带端口、不要用 `127.0.0.1`、路径大小写要一致 |
| `AADSTS700016: application not found` | client id 复制错，或授权时登录了别的账号/租户；确认应用「支持的账户类型」包含个人账号 |
| `AADSTS65001: consent required` | 权限没加齐或没同意；到 API 权限补齐 `Files.ReadWrite.AppFolder`、`User.Read`、`offline_access` 后重新授权 |
| `AADSTS90094: admin consent required` | 用了工作/学校账号；换个人账号（且 AppFolder 本身不支持工作账号） |
| 授权页能登录，但 Yichuan 报 403 / Insufficient privileges | 缺 `User.Read`；补齐权限后先「退出登录」再「授权 OneDrive」（清掉旧 scope 的令牌） |
| 授权页提示「应用未经验证」 | 个人账号应用常见提示，确认应用名后继续即可 |
| 浏览器显示无法连接 `localhost:<端口>` | 授权期间不要关闭 APP 窗口；180 秒超时后重试。若系统把 localhost 解析到 IPv6，浏览器通常会自动回退到 IPv4；仍失败时把重定向 URI 改成固定端口的 `http://localhost:38471/callback` 并让 APP 使用同一端口（属高级改法） |
| 找不到 AppFolder | 确认用的是个人账号；AppFolder 在 `OneDrive/Apps/<应用显示名>/`，首次写入后才会出现 |
| **他人账号**授权时报"需要管理员批准"或 `AADSTS90094` | 可能是发布者验证门槛，见 §5.1 |

### 5.1 分发门槛：发布者验证（已知限制，暂不处理）

在门户的「品牌打造和属性」页会出现三条提示：

1. 发布者域是 `*.onmicrosoft.com` → 同意屏显示"未验证"（只是标记，不影响使用）
2. **End users cannot grant consent to newly registered multitenant apps without verified publishers** → 未验证的多租户应用，最终用户可能无法自行同意
3. 想绑 MPN 做发布者验证时：**onmicrosoft.com 不允许作为发布者域**，必须换成租户内已做 DNS 验证的自定义域，且与 MPN 主联系人域一致

**影响范围**：自用（应用拥有者在自己的租户内同意）**不受影响**；把共享 client id 分发给他人时，对方**可能**被拦住。

**判定方法**：用一个**第二个微软账号**（个人账号优先）完整走一次授权。如果出现"需要管理员批准"或 `AADSTS90094`，即为被拦。

**暂缓理由**：发布者验证需要自定义 DNS 域 + MPN 账号，对个人项目成本过高；Joplin / rclone 用的同样是未验证的多租户应用，个人账号用户仍可正常授权，因此这条警告大概率是"提示 + 特定条件下才拦截"。

**若真被拦，备选路径**：① 引导用户按 §1 用自己的账号注册应用（client id 需重新构建，§3.2）；② 企业用户由管理员授予同意；③ 走发布者验证。

---

## 6. 安全清单

- **不要**给这个应用创建 client secret，也不要把它改成机密客户端——Yichuan 用 PKCE，secret 只会增加泄露面。
- client id 是公开标识，不承担鉴权；真正保护数据的是用户同意 + 短期令牌 + `YIC_KEY` 密封。
- 建议给这个应用单独注册，不要复用其它生产应用；权限只留上面三项。
- 换机器/重装后重新授权即可；旧 refresh token 可到 Microsoft 账号隐私页撤销。

---

## 7. 参考

- [Redirect URI 限制与 localhost 例外（Microsoft Learn）](https://learn.microsoft.com/entra/identity-platform/reply-url)
- [Microsoft Graph 权限参考：Files.ReadWrite.AppFolder](https://learn.microsoft.com/graph/permissions-reference)
- [RFC 8252 §7.3 — loopback 重定向](https://tools.ietf.org/html/rfc8252#section-7.3)
