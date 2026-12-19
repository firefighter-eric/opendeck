# 验证记录

[运行指南](guide.md) · [待验收项](../TODO.md) · [PR #2](https://github.com/firefighter-eric/opendeck/pull/2) · [自动检查](https://github.com/firefighter-eric/opendeck/actions/workflows/checks.yml)

## 复现

在仓库根目录按顺序执行。测试创建临时的用户目录、项目、状态和回环监听端口。请保留足够的可用空间，并使用支持稀疏文件的文件系统。

```sh
npm ci --prefix web
npm --prefix web test
npm --prefix web run build
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked --all-targets
cargo build --locked --release
node web/tests/workspace.mjs target/release/opendeck
node web/tests/proxy.mjs target/release/opendeck
```

前端构建包括 TypeScript 类型检查。代理用例需要 OpenSSL，生成临时测试证书，只让此次测试客户端信任它。集成测试通过真实 HTTP、WebSocket 和 PTY 验证构建产物。需要 Node 24 或更高版本运行测试。

若已装 Herdr，可以追加以下步骤。脚本仅创建和关闭带随机名的测试会话。第二个可执行文件负责重启 Web，可以替换为待验证的新版本。

```sh
cargo build --locked
OPENDECK_TEST_HERDR=1 node web/tests/workspace.mjs target/debug/opendeck target/release/opendeck
```

## Docker 验证 Linux

在有 Docker 的环境从仓库根目录执行。默认用 Debian Bookworm 构建，依次在 Debian 12、Ubuntu 22.04 和 24.04 容器中验证。也可直接查看 GitHub Actions 中的 Linux 任务。

```sh
bash scripts/verify-linux.sh

# 只跑 Debian 基线
bash scripts/verify-linux.sh debian:bookworm-slim
```

构建时需要拉取基础镜像与锁定依赖，构建上下文按[允许列表](../.dockerignore)传入。[验证脚本](../scripts/verify-linux.sh)逐个核对可执行文件的 SHA-256，记录系统、CPU、glibc 和动态库。每个发行版先用 `runtime` 镜像验证无 Node、Rust 和 Herdr 时的独立启动与守护进程生命周期，再在同一系统上用 `verify` 镜像加入 Node 测试驱动，运行相同的跨进程测试。测试使用普通用户、只读根文件系统、容器内回环和可写的临时目录，不挂载主机目录，不对外映射端口。

[首次跨发行版验证](https://github.com/firefighter-eric/opendeck/actions/runs/50474892559/job/155743978125)的日志中，三组 x86_64 容器的 OpenDeck 文件校验值完全一致，均通过独立启动和跨进程测试。

| 容器用户空间 | 实测 glibc | 结果 |
| --- | --- | --- |
| Debian 12 Bookworm | 2.36 | 通过 |
| Ubuntu 22.04 LTS | 2.35 | 通过 |
| Ubuntu 24.04 LTS | 2.39 | 通过 |

可以给这三种环境使用相同架构的 Linux 构建。容器共用宿主机内核，无法替代真实 SSH 登录策略、GPU 服务器、共享盘缓存和浏览器编解码器测试。其他发行版、系统库和 CPU 架构需要另验。

## 首次交付的实测范围

本机为 Apple Silicon、macOS 27.3。使用已登录 Chrome、临时项目和独立状态目录。未使用用户已有的 Agent、真实数据集或远端存储凭据。

| 场景 | 检查及结果 |
| --- | --- |
| 工作区切换 | 在 1680 × 969 和 390 × 844 检查打开与管理入口。桌面实测上级、主目录、隐藏目录、路径输入、筛选、移除后重开，切换与刷新恢复 README、JSON 和所选 Shell。跨进程测试覆盖 206 个目录分页、同名根、失效路径、删除最后一项和重启后的重新验证 |
| 终端文件 | Mac Chrome 普通单击不跳转。⌘ + 左键直接打开折行的中英文绝对路径。Zsh 切换目录再返回，分别打开两份同名 JSONL，项目外文件只读，刷新不恢复。验证 Range、同级文件拒绝、私有状态与对象清单拒绝 |
| 终端目录和异常路径 | 从搜索模式定位嵌套目录，项目外目录进入选择器。Ctrl 分支由前端单元测试覆盖。符号链接按最终目标检查，拒绝私有状态和对象清单的别名 |
| 重连与路径修正 | 在工作区和外部目录分别创建 `uv.lock`。Zsh 进入外部目录，运行 `ls` 后刷新。直接点击同一行打开外部文件，无确认步骤。缺失文件触发修正栏，改为原目录中的有效文件名后按 Enter 打开 |
| 清屏与目录分页 | Zsh 执行 `clear` 后，新输出的相对文件可直接打开。240 个子目录中点击未加载的目标，直接展开目标，保留手动加载下一页的入口。加载后目录和子文件没有重复 |
| 工作台 | 桌面 1680 × 969 下检查文件树、多标签、数据表、字段和真实 Zsh。键盘调整分隔条，缩窄到 390 × 844 后只显示主内容，恢复宽度后两侧面板和原记录恢复。用路径搜索直接打开 CSV 后回到原记录。切换到空项目再返回，原文件、选中行和终端恢复 |
| 文档与编辑 | Markdown 表格、相对图片与 Mermaid 渲染成功。JSON 嵌套数组展开、中文与原文切换正确。CSV 核对两行，单页 PDF 显示文字，HTML 沙盒阻止测试脚本。修改 Python 文件并保存、重新打开。含空格路径与 Git HEAD 差异符合预期 |
| 编辑冲突 | 解压单文件版本，在浏览器保留未保存文本，再从外部改写同一文件。保存返回 409，Compare 显示磁盘与草稿两份内容，原文件未被覆盖。重新打开文本，按 ⌘F 输入搜索词，经过多次会话轮询后查找框仍在，替换并保存后核对磁盘内容 |
| 图表刷新 | 打开含 Mermaid 的 Markdown，记录图像的 Blob URL。经过 14 秒会话轮询、折叠侧栏和往返另一标签后仍为同一个 URL。给流程图增加节点并重新加载文件后，图像与 URL 更新 |
| 数据与媒体 | 从第 3 条样本打开相对图片，缩放后返回仍选中第 3 条。全文搜索命中第 1 条，关闭筛选恢复第 3 条。在 1,203 行样本上跳至第 1,010 行，指定标签命中 601 行。另用 8 秒 MP4 实测播放、暂停，3 秒静音 WAV 播放到结尾 |
| 大文件接口 | 1 GiB 稀疏文件从第 1,073,741,800 字节起请求，返回 HTTP 206 和 24 字节，越界返回 416。后台数据扫描期间仍可请求媒体并取消扫描 |
| JSONL | 1,400 行已知分布中嵌套字段命中 280 行。验证跨缓冲区中文、CRLF、坏行、9 MiB 长行、末行无换行、跳转、抽样和旧游标拒绝。覆盖 gzip、Zstandard，以及本机模拟的 HTTP Range、顺序流、对象换版和 404 |
| 目录与访问 | 409 项目录分三页，无重复、遗漏或跨项目游标复用。验证认证、过期、注销、Host、HTTP 与 WebSocket 来源、目录穿越、越界符号链接和对象清单位置 |
| 会话 | 并发启动、两个项目的独立 shell、两个客户端移交输入控制、活跃时拒绝 retire、关闭 Web 后任务继续。重新启动后核对守护进程和 PTY 子进程 PID、输入只生效一次。模拟不兼容握手时保留原监听端点 |
| Mac 启动终端挂断 | 另用一对临时 PTY 启动解压后的程序。写到第 2 条时关闭主端，确认 Web 因 SIGHUP 退出。原 Zsh 写完 30 条独立进度记录和约 820 kB 输出。重新启动 Web 后核对 PID 和末屏标记，再通过 WebSocket 输入中文并核对输出文件 |
| HTTPS 与 Herdr | 回环 HTTPS 代理下 WSS、Range 与重启恢复通过。独立 Herdr 0.9.5 进入备用屏、改变尺寸、在 Web 跨构建重启后继续接收输入 |

### 首屏读取对照

以下是一次本机集成测试的记录。两个文件使用相同前缀，尾部由稀疏扩展生成。未预建索引，首屏均为 80 行。

| 文件长度 | 解析器消耗 | HTTP 响应正文 | 本机请求耗时，四舍五入 |
| ---: | ---: | ---: | ---: |
| 258,760 B | 4,230 B | 10,597 B | 1 ms |
| 8 GiB | 4,230 B | 10,601 B | 1 ms |

解析器计数不含缓冲预读，响应正文包含 JSON 编码和元数据。这里记录的是回环请求，不能据此推算物理磁盘读取、冷启动、浏览器绘制、内存峰值或网络盘吞吐。完整扫描按用户操作单独触发。

另用本机刚写入的 512 MiB 非稀疏文件做一次并发测试。每行 512 字节，共 1,048,576 条相同的合法 JSON 记录。首屏读取 40,960 字节。扫描嵌套字段期间，Zsh 命令从发送到收到结果约 1.8 ms，请求 64 KiB 范围响应约 0.6 ms，取消到观察到任务结束约 0.5 ms。重新扫描核对命中数并跳至第 1,048,570 行。每 80 ms 采样一次 Web 进程 RSS，采样最大值 6,784 KiB。该数字不包含浏览器、守护进程、文件系统缓存或采样间隙的峰值。单次合成数据结果仅作回归参考。

### Herdr 接入结论

在 0.9.5 中检查 `herdr api schema --json`，能看到会话快照、Agent 列表、窗格读取、输入和按键等接口。尚未证实可以独立取得指定窗格的连续终端流并隔离多个客户端的尺寸。当前通过真实 PTY 运行完整 Herdr。Claude Code、Codex 和 OpenCode 只提供主机启动入口，未连接真实账号发起推理。

## 功能回归

- 快览在 Mac Chrome 的 1040 × 739 和 420 × 679 视口通过。用图片、视频交替切换，核对视频默认暂停、Esc 后标签数不变、Enter 仅打开一份。窄屏另测搜索结果范围、鼠标快览按钮与末项边界。

- JSONL Viewer 2.0 在 Mac Chrome 的隔离数据集验证组合条件、嵌套列、前后翻页、抽取 12 条及退出结果。1,400 行中的 280 条分为 100、100、80 条，第二页首项为物理行 502。接口测试逐条比对行号，并覆盖大记录页边界、gzip、Zstandard、抽样去重与文件换版拒绝。
