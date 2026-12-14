<p align="center">
  <img src="docs/assets/readme/hero.svg" width="100%" alt="驿传：用 OneDrive 中转的 GitHub 库管员。断桥下，一艘船载着任务箱，经 OneDrive 把代码送到 GitHub 仓库。">
</p>

<h1 align="center">驿传 · Yichuan</h1>

<p align="center">
  <a href="https://github.com/kaikaiiiiiii/yichuan/releases/latest">
    <img alt="下载 Windows 安装包" src="https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD-Windows%20%E5%AE%89%E8%A3%85%E5%8C%85-2ea44f?logo=windows&logoColor=white">
  </a>
  <img alt="Windows 10+" src="https://img.shields.io/badge/platform-Windows%2010%2B-1b2230">
  <img alt="版本 0.1.0" src="https://img.shields.io/badge/version-0.1.0-2563eb">
</p>


> 当前是早期版本（0.1.0），功能和界面还会调整。

---

## 为什么要开发驿传

`git clone` / `push` / `pull` 都是一条不能中断没有续传的长连接，一但中断就得重头开始。大仓库、跨地域、移动网络下，最难受的不是慢，而是永远完不成；尤其是 clone，断了就得从头再来。同时，手上有多个库、多个 GitHub 账号时，逐个操作很费时间；想把静态页面发到 GitHub Pages，也要反复走一遍 git 流程。

驿传不靠把 git 变快，而是换一种完成方式：

- 把真正的 git 操作交给云端的「替身」，本地只负责打包和传文件；
- 用 OneDrive 做中转，绕开不稳定的 git 长连接；
- 把多个库、多个账号的重复操作收进一个窗口。

另外，驿传还有如下一些功能：

- `发布目录`：将本地文件直接发送到 Github Pages，而无需在本地维护 git；支持增量发布。
- `批量管理`：多账号多库管理，比起自行写脚本，驿传更方便。

## 它是怎么工作的

| 角色 | 做什么 |
|---|---|
| **本机 APP** | 你桌面上的驿传：预检、打包、上传、派发、对账 |
| **OneDrive** | 中转站：存放任务包和结果包 |
| **替身** | 你自己 GitHub 账号下的 GitHub Actions 执行器：取包、校验、执行 git。按需唤起。|
| **目标仓库** | 真正被 clone / push / pull 的 GitHub 仓库 |

**「替身」是什么？** 驿传会在你自己的 GitHub 账号下部署一个 `yichuan-relay` 仓库；这个仓库里的 GitHub Actions 在 APP 发起任务时被唤起，完成一次 clone / push / pull 后退出。它替你的本机做 git 操作，所以叫「替身」。

![四列角色、流程自上而下：本机 APP 预检、打包、上传、派发；OneDrive 本机侧经 Microsoft 服务器同步到替身侧；替身取包、校验、解封、执行 git；目标仓库 ref 前进，APP 用 run 结论和远端 ref 对账](docs/assets/readme/flow.svg)

驿传提供了一些基本 git 命令任务的替代实现方式。当一个任务生成时，本机 APP 先预检远端，再把增量打包成任务包放进 OneDrive，并触发 GitHub Actions 替身执行远端工作。OneDrive 把任务包同步到替身可见的一侧，替身取包、校验、解封凭据后执行真正的 git 操作。

本地只负责传任务包，git 操作在云端执行；多个库可以并发，同一个库串行。

## 能做什么

- **异步 git 操作**：clone / push / pull 任务由 GitHub Actions 上的替身执行，打包后经 OneDrive 转发，不需要在本机守候。
- **多库批量**：多个库、多个账号一起更新；不同库并发，同一库串行。
- **快速发布 GitHub Pages**：把网页或普通文件夹发布到 GitHub Pages 使用的仓库/分支。
- **多账号统一管理**：多个 GitHub 账号在一个窗口切换；非 GitHub 仓库可走本机 git 直连。

## 安装

从 [GitHub Releases](https://github.com/kaikaiiiiiii/yichuan/releases/latest) 下载最新的 Windows 安装包，双击安装。

## 第一次使用

1. **从 Github 获取访问令牌**：点击 [这里](https://github.com/settings/tokens/new) 创建令牌，权限勾选 `repo` 和 `workflow`。你也可以创建 Fine-grained 令牌实现更精细的权限控制。
2. **连接 GitHub**：打开驿传「设置 → 账号」，粘贴获得的 GitHub 访问令牌。
3. **申请 Microsoft 微软账号**：[申请地址：https://signup.live.com/](https://signup.live.com/)。免费账号默认 5GB 空间，不需要安装 OneDrive 客户端，驿传会通过网页获得授权。
4. **连接 OneDrive**：打开驿传「设置 → OneDrive」，账号登录授权。
5. **部署替身**：打开驿传「设置 → 替身」，点「部署」，等进度走完。替身会创建在你自己的 GitHub 账号下。
6. **选择工作区**：打开「设置 → 工作区」，选一个文件夹。驿传会扫描它下面的仓库和目录。
7. **开始使用**：在「本地库」点「＋ 添加库/目录」，选中一个库，点「探测」看状态，再点「推」。

## 常见问题

**代码安全吗？**

任务包放在你自己的 OneDrive；凭据加密保存在本机；替身是你自己的 GitHub 仓库。驿传没有自己的服务器。但你需要保管好 OneDrive 账号，且不要为替身仓库添加协作者。

**支持 GitLab / Gitee 吗？**

暂时只支持 GitHub。

**未来有计划支持 GitLab / Gitee 吗？**

有。

**支持 LFS / 子模块吗？**

暂不支持。

**未来有计划支持 LFS / 子模块吗？**

有。

**任务能取消吗？**

排队中的草稿可以取消；开始执行后只能等它结束，或者重新发起。

**未来有计划允许任务取消吗？**

有。

**安装时提示未知发布者怎么办？**

点「更多信息」→「仍要运行」。

## 文档

- [操作标准](docs/OPERATIONS.md)：每个按钮做什么，失败了怎么办。
- [OneDrive 授权](docs/ONEDRIVE_SETUP.md)：个人账号与 AppFolder。
- [GitHub 令牌](docs/TOKENS.md)：需要哪些权限。
- [技术实现原理](docs/ARCHITECTURE.md)。

遇到问题或有建议，欢迎在 [Issues](https://github.com/kaikaiiiiiii/yichuan/issues) 反馈。

## 许可

本仓库暂未附 `LICENSE` 文件，默认保留所有权利。

---