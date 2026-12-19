# 想法与调研

[已确认需求](product.md) · [系统架构](architecture.md) · [开发任务](../TODO.md)

本页保留讨论线索。下列扩展尚未承诺交付，采纳后再移入需求或架构文档。

## 值得进一步讨论

| 想法 | 要回答的问题 |
| --- | --- |
| 最近产出与 `opendeck show` | 能否让脚本主动报告一组结果，区分主文件与附件，并避免全盘扫描和强制切换标签？ |
| 快速预览与收藏 | 能否用空格和方向键连续筛选图片、标星，再把选中的文件交给当前 Agent？ |
| 引用正在看的位置 | 怎样把视频时间段、图片区域、代码行、文档段落或样本字段放进可编辑草稿？能否攒多条意见后确认目标会话再发送？ |
| 版本复核 | 新版能否回到上一次标记的位置，支持图片滑动、同时间点音视频切换和未解决意见复查？ |
| 远程素材与协作 | 截图粘贴、拖入文件、Agent 接力、开发端口预览、完成通知和移动端查看中，哪项最能减少切换工具？ |
| 更深入的数据分析 | 哪些任务需要 SQL、分组聚合、跨数据集对比、导出或 Parquet 支持？有真实负载后再评估 Arrow、DataFusion 或其他引擎。 |
| 更灵活的部署 | 在 Linux 和 macOS 上是否需要让 SSH 直接转发 Web 服务的 Unix Socket，省去主机上的 TCP 监听？它与内部会话 Socket 必须隔离。 |
| 更新会话守护进程 | 若长任务长期阻止守护进程更新，是否值得实现保留 PTY 与进程身份的实时交接？ |

## 设计与技术参考

- [Codex](https://openai.com/index/introducing-the-codex-app/) 和 [Claude Code Desktop](https://code.claude.com/docs/en/desktop#arrange-your-workspace) 用于研究项目切换、按需展开的面板与会话布局。[VS Code](https://code.visualstudio.com/docs/editing/getting-started/userinterface) 用于参考文件导航与标签操作。
- [Herdr 会话与客户端](https://github.com/herdrdev/herdr/blob/v0.9.5/docs/next/website/src/content/docs/zh-cn/concepts.mdx#L55-L75) 和 [Socket API](https://herdr.dev/tui/docs/socket-api/) 用于区分终端运行、会话保持与接口能力。0.9.5 可作初始兼容性参考，按实际服务器版本复核。
- [Herdr Web UI](https://github.com/devswha/herdr-web-ui)、[社区讨论](https://github.com/herdrdev/herdr/discussions/5331)、[barnuri/herdr-web](https://github.com/barnuri/herdr-web) 和 [eyalev/herdr-web](https://github.com/eyalev/herdr-web) 用于比较接入完整客户端与单窗格的方法。
- [MulmoTerminal](https://github.com/receptron/mulmoterminal) 参考输出路径和媒体预览，[Dinotty](https://github.com/xichan96/dinotty) 参考终端与文件导航，[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 参考扩展机制，[code-server FAQ](https://coder.com/docs/code-server/FAQ) 参考 Webview 场景。

这些项目提供设计和技术参考。复用源码前单独核查许可、依赖和兼容性。
