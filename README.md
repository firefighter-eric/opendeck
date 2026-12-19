# OpenDeck

**One workspace. Every agent. Anywhere.**

OpenDeck 是面向算法工程师的跨平台、自托管 Web 工作台，也适合日常开发和多媒体制作。用浏览器查看本机或远程服务器上的数据、文档和媒体，在同一页操作终端和 AI Agent。

> **首个可运行版本**　优先在 Apple Silicon Mac 上使用。Rust 可执行文件内嵌 React + TypeScript 前端，另一个独立进程维持终端。Linux 持续运行 Docker 回归。Windows 适配见 [TODO](TODO.md)。

## 在 Mac 上开始

从仓库根目录构建，开发机需要 Node.js 24、稳定版 Rust 和系统编译工具。

```sh
npm ci --prefix web
npm --prefix web run build
cargo build --locked --release
./target/release/opendeck serve .
```

用 Chrome 打开 [http://127.0.0.1:8080](http://127.0.0.1:8080)，在同一主机的另一个终端运行 `./target/release/opendeck approve CODE`，将 `CODE` 换成自己浏览器显示的配对码。如果使用 CI 中的 macOS 压缩包，解压后直接运行 `./opendeck serve /path/to/project` 和 `./opendeck approve CODE`。

配对后，在左上角的项目菜单中选择 **Open Folder…**，浏览运行 OpenDeck 的主机目录或输入 `~/projects`。用 **Manage Workspaces…** 搜索、切换或移除工作区。

在 Shell 输出中，按住 **⌘**（Mac）或 **Ctrl**（Linux、Windows）并单击路径，直接打开文件或定位目录。项目外文件在原工作区只读预览。[操作说明](docs/guide.md#目录与工作区)

终端拥有启动用户的系统权限。只授权自己的浏览器，用普通账号打开可信项目。详见[运行与升级指南](docs/guide.md)和[验证记录](docs/verification.md)。

## 一天里的三个场景

- 打开共享盘上几十 GB 的 `train.jsonl`，展开一条样本，播放它引用的视频，返回时仍停在原记录。
- 阅读带相对路径图片的 Markdown，从终端输出直接打开新成片，拖到第 42 秒看字幕，再回到原会话提出修改意见。
- 在大标签页里运行 Herdr，或直接使用 Claude Code、Codex、OpenCode 和普通 shell。关闭浏览器或更新 OpenDeck，运行中的 Agent 继续工作。

最大的区域留给当前内容。左侧按需展开文件树，右侧一次显示一个真实终端，底部终端可折叠。会话列表显示退出、响铃和程序明确报告的状态。

## 部署目标

每个操作系统与 CPU 架构独立构建，统一用 `opendeck serve` 启动 Web 服务和独立的会话守护进程。

- **本机使用**　直接在 Linux 或 Mac 上启动，用同一台电脑的浏览器打开本地地址，无需 SSH。
- **远程使用**　例如从 Mac 用 Chrome 访问 Linux GPU 服务器。服务默认只监听主机回环地址，通过 SSH 转发一个端口即可，浏览器所在的电脑无需安装 OpenDeck。

文件、终端和 Agent 都在运行 OpenDeck 的主机上。浏览数据和使用内置终端都不依赖 Herdr，按需复用主机上已有的 CLI 和登录状态。详见[平台与验收范围](docs/product.md#平台与验收范围)。

## 项目文档

| 想了解什么 | 去哪里看 |
| --- | --- |
| 产品为谁服务，怎样才算做完 | [产品需求与验收](docs/product.md) |
| 文件、数据、媒体和终端如何在一页协作 | [界面与交互设计](docs/design.md) |
| 技术栈、通信、数据读取、升级与安全边界 | [系统架构](docs/architecture.md) |
| 文档、代码和测试如何组织 | [项目结构](docs/project-structure.md) |
| 先做什么、哪些任务还没完成 | [TODO](TODO.md) |
| 有哪些构想和参考项目 | [想法与调研](docs/ideas.md) |
| 新的 AI 工作区如何接手 | [协作说明](AGENTS.md) |
