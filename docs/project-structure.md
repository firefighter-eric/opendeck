# OpenDeck 项目结构

[项目概览](../README.md) · [系统架构](architecture.md) · [协作说明](../AGENTS.md)

前后端在同一个仓库中维护。Linux 和 macOS 优先，Windows 后续适配。各平台共用一套前端和 Rust 业务逻辑，按操作系统和 CPU 架构分别发布单个可执行文件。详见[跨平台设计](architecture.md#跨平台设计)与[运行拓扑](architecture.md#运行拓扑)。

## 讨论如何变成功能

| 信息 | 维护位置 | 例子 |
| --- | --- | --- |
| 用户介绍与导航 | [README](../README.md) | 工具解决什么问题，已有和规划中的能力 |
| 待判断的想法 | [想法与调研](ideas.md) | 是否允许将多条审阅意见一次发给 Agent |
| 已确认的需求 | [产品需求](product.md) | 可以在共享盘上逐条检查大型 JSONL，坏行不阻塞浏览 |
| 跨功能交互 | [界面设计](design.md) | 从图片或视频返回时保留来源和阅读位置 |
| 工程决策 | [系统架构](architecture.md) | 为什么由独立进程持有 PTY，怎样兼容升级 |
| 可执行任务与进度 | [TODO](../TODO.md) | 用两份大小不同的样本验证首屏读取量有上限 |
| 接手与验证约定 | [AGENTS.md](../AGENTS.md) | 如何复现问题、验证改动并交接 |

已确认的要求可以直接写入产品文档。想法被采纳后，在原处移除或链接到需求。准备开发时按用户可以尝试的行为拆任务，链接对应验收条件。只有改变公共交互或技术边界时才更新相应文档。

## 代码布局

目前只有一个 Cargo 包。Web 和守护进程共用同一可执行文件。

```text
opendeck/
├── Cargo.toml / Cargo.lock / build.rs
├── src/
│   ├── main.rs             CLI、监听、静态资源和路由
│   ├── workspaces.rs       主机目录选择、项目注册和工作区历史
│   ├── links.rs            终端文件定位与临时只读预览
│   ├── auth.rs             配对、来源和登录会话
│   ├── files.rs            目录游标、文件句柄、保存、Git 和 Range
│   ├── data.rs             JSONL 读取、解压、HTTP 对象、筛选与索引
│   ├── ipc.rs              本机通信、版本握手、启动与退出
│   └── terminal.rs         守护进程、PTY、终端屏幕和 WebSocket
├── web/
│   ├── src/
│   │   ├── main.tsx / Workspace.tsx / Explorer.tsx
│   │   ├── Dataset.tsx / Fields.tsx
│   │   ├── Viewer.tsx / Editor.tsx / Markdown.tsx / Pdf.tsx / Spreadsheet.tsx
│   │   ├── WorkspacePicker.tsx / workspaces.css
│   │   ├── TerminalView.tsx / TerminalFile.tsx / terminalLinks.ts
│   │   └── api.ts / ui.tsx / styles.css
│   └── tests/              可执行文件端到端验证、临时 HTTPS 反向代理
├── Dockerfile              Linux 构建、隔离测试和独立运行镜像
├── scripts/verify-linux.sh Debian 与 Ubuntu 共用一个 Linux 二进制做回归
└── .github/workflows/checks.yml
```

- **服务边界**　Web 服务通过版本化协议连接守护进程。数据模块从文件层获得已授权的读取能力，终端模块不承担文件浏览和后台查询。
- **平台差异**　`main` 和 `ipc` 处理进程启动和升级，`terminal` 适配伪终端和子进程，`files` 处理主机路径与权限。`ipc` 将帧格式与平台传输方式分开。先在各模块内封装差异，避免按系统复制整套目录。
- **接口协作**　区分浏览器与 Web 服务的接口、Web 服务与守护进程的内部协议。涉及协议变更时一起检查两端，并验证新 Web 与旧守护进程的兼容性。
- **开发与发布**　开发时 Vite 可代理到 Rust 服务。发布构建将前端静态资源嵌入可执行文件。程序按启动角色运行，主机无需另起前端服务。
- **测试数据**　单元测试就近组织，跨进程场景使用隔离的临时工作区。提交小型脱敏样例，大文件在测试时生成。个人配置、数据集、缓存、模型权重、构建产物和凭据留在版本库外。
