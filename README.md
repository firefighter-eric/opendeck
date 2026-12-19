# OpenDeck

**One workspace. Every agent. Anywhere.**

OpenDeck 是面向算法工程师的跨平台、自托管 Web 工作台，也适合日常开发和多媒体制作。用浏览器查看本机或远程服务器上的数据、文档和媒体，在同一页操作终端和 AI Agent。

> **项目状态**　目前只有设计文档和开发计划，尚无可运行版本。已确定采用 Rust、React + TypeScript 和双进程架构。

## 一天里的三个场景

- 打开共享盘上几十 GB 的 `train.jsonl`，展开一条样本，播放它引用的视频，返回时仍停在原记录。
- 阅读带相对路径图片的 Markdown，从终端输出直接打开新成片，拖到第 42 秒看字幕，再回到原会话提出修改意见。
- 在大标签页里运行 Herdr，或直接使用 Claude Code、Codex、OpenCode 和普通 shell。关闭浏览器或更新 OpenDeck，运行中的 Agent 继续工作。

最大的区域留给当前内容。左侧按需展开文件树，右侧一次显示一个真实终端，底部终端可折叠。后台任务等待确认时只提醒，不抢焦点。

## 部署目标

**从第一版起按跨平台设计，首批在 Linux 和 macOS 上原生运行，后续适配 Windows。** 计划按操作系统和 CPU 架构分别发布单个可执行文件，统一用 `opendeck serve` 启动 Web 服务和独立的会话守护进程。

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
