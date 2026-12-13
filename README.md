<p align="center">
  <img src="docs/assets/readme/hero.svg" width="100%" alt="驿传：网络不稳也能把代码推上去。数据包经 OneDrive 中转，由 GitHub Actions 上的替身完成推送。">
</p>

<h1 align="center">驿传 · Yichuan</h1>

<p align="center">
  <b>网络不稳，也能把代码推上去。</b><br>
  把 git 推送变成可以断点续传的文件，经 OneDrive 中转，由 GitHub Actions 替你完成。
</p>

<p align="center">
  <a href="https://github.com/kaikaiiiiiii/yichuan/releases/latest">
    <img alt="下载 Windows 安装包" src="https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD-Windows%20%E5%AE%89%E8%A3%85%E5%8C%85-2ea44f?logo=windows&logoColor=white">
  </a>
  <img alt="Windows 10+" src="https://img.shields.io/badge/platform-Windows%2010%2B-1b2230">
  <img alt="版本 0.1.0" src="https://img.shields.io/badge/version-0.1.0-2563eb">
</p>

驿传是一个 Windows 桌面应用。你照常点「推送」或「拉取」，它会把要传的内容打包成可以续传的文件，经你的 OneDrive 中转，再由 GitHub Actions 上的一个「替身」完成真正的 git 操作。网络断了，接着传就行。

代码最终仍然在你的 GitHub 仓库和本地磁盘上；传输过程中，任务包会短暂放在你的 OneDrive。驿传没有自己的服务器，长期凭据加密保存在本机，替身运行在你自己的 GitHub 账号下。

> 当前是早期版本（0.1.0），功能和界面还会调整。

**适合**：网络不稳定、推送经常中断、仓库比较大，或者经常需要发布网页和文件夹的人。<br>
**不适合**：必须秒级完成、依赖 LFS 或子模块、使用 GitLab / Gitee 的人。

---

## 能做什么

- **断点续传**：一次推送被拆成文件，网络断了接着传，不用从头开始。
- **大仓库慢慢推**：可以最小化到托盘，让它在后台继续。
- **发布网页和文件夹**：把普通文件夹发布到 GitHub 仓库或分支，支持覆盖和追加。
- **拉取远端更新**：同步、拉取、克隆都在一个窗口里完成。
- **多个库、多个账号**：不同仓库可以并行，同一个库不会互相打架。
- **状态一眼看懂**：一致、领先、远端有更新、分叉、未知、同步中。
- **自己的账号和仓库**：替身部署在你自己的账号下，代码不经过驿传的服务器。

## 它是怎么工作的

![数据怎么走：本机 APP 打包上传，OneDrive 中转，GitHub Actions 上的替身执行，最后到达目标 GitHub 仓库](docs/assets/readme/flow.svg)

你只需要点「推」或「拉」。打包、上传、检查都由 APP 完成；GitHub Actions 上的替身只负责执行这一次操作，跑完即走。

## 安装

从 [GitHub Releases](https://github.com/kaikaiiiiiii/yichuan/releases/latest) 下载最新的 Windows 安装包，双击安装。

- 需要 Windows 10 或 11。
- 需要一个 GitHub 账号，以及一个个人 Microsoft 账号（用于 OneDrive）。
- 如果 Windows 提示「未知发布者」，点「更多信息」→「仍要运行」。

## 第一次使用

1. **连接 GitHub**：打开「设置 → 账号」，粘贴一个 GitHub 访问令牌。创建令牌时勾选 `repo` 和 `workflow`；[详细步骤](docs/TOKENS.md)。
2. **连接 OneDrive**：打开「设置 → OneDrive」，用个人 Microsoft 账号登录授权。不需要注册 Azure 应用。
3. **部署替身**：打开「设置 → 替身」，点「部署」，等进度走完。替身会创建在你自己的 GitHub 账号下。
4. **选择工作区**：打开「设置 → 工作区」，选一个文件夹。驿传会扫描它下面的仓库和目录。
5. **开始使用**：在「本地库」点「＋ 添加库/目录」，选中一个库，点「探测」看状态，再点「推」。

## 看懂状态

![六个状态词：一致、领先 N、远端有更新、分叉、未知、同步中](docs/assets/readme/states.svg)

对象卡片上只有六个状态：一致、领先 N、远端有更新、分叉、未知、同步中。它们显示的是上次检查的结果，点「探测」才会更新。

## 常见问题

**推送为什么要等几分钟？**

一次推送要经过打包、上传 OneDrive、排队、GitHub Actions 执行和检查，几分钟是正常的。长任务会在任务中心显示进度。

**代码安全吗？**

任务包放在你自己的 OneDrive；凭据加密保存在本机；替身是你自己的 GitHub 仓库。驿传没有自己的服务器。任务包本身没有端到端加密，敏感代码请自行评估。

**支持 GitLab / Gitee 吗？**

替身只支持 GitHub。其他平台的仓库会用本机 git 直连，不经过 OneDrive。

**支持 LFS / 子模块吗？**

暂不支持。

**任务能取消吗？**

排队中的草稿可以取消；开始执行后只能等它结束，或者重新发起。

**安装时提示未知发布者怎么办？**

点「更多信息」→「仍要运行」。

## 文档

- [操作标准](docs/OPERATIONS.md)：每个按钮做什么，失败了怎么办。
- [OneDrive 授权](docs/ONEDRIVE_SETUP.md)：个人账号与 AppFolder。
- [GitHub 令牌](docs/TOKENS.md)：需要哪些权限。
- [设计文档](docs/DESIGN.md)：系统结构与一次 push 的完整流程。

遇到问题或有建议，欢迎在 [Issues](https://github.com/kaikaiiiiiii/yichuan/issues) 反馈。

## 许可

本仓库暂未附 `LICENSE` 文件，默认保留所有权利。

---

<p align="center">
  <sub>驿传 · Yichuan — 慢可以接受，重来不可以。</sub>
</p>
