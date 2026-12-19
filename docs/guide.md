# OpenDeck 运行与升级

[项目概览](../README.md) · [验证记录](verification.md) · [架构](architecture.md)

## 第一次运行

选取可信的项目目录并使用普通用户。从 [GitHub Actions](https://github.com/firefighter-eric/opendeck/actions/workflows/checks.yml) 成功的运行记录下载对应架构的构建产物，解压下载的 ZIP 和其中的 tar.gz。优先使用 Apple Silicon Mac 版。Linux 的 x86_64 测试包来自 Debian 构建，容器实测组合见[验证记录](verification.md)。CI 产物保留 7 天。Mac 构建未做 Apple Developer ID 签名及公证，也可以在源码根目录自己构建。

```sh
# 仅开发机需要 Node.js 24、Rust stable、系统 C 编译器及链接器
npm ci --prefix web
npm --prefix web run build
cargo build --release --locked
cd target/release
```

在有可执行文件的目录启动，可传入一个或多个绝对路径。下文使用示例路径，请改成实际目录。

```sh
./opendeck serve /path/to/project /path/to/experiments --port 8080
```

1. 用 Chrome 打开终端打印的地址，默认 [http://127.0.0.1:8080](http://127.0.0.1:8080)。
2. 在同一主机、同一用户的另一个终端中运行 `./opendeck approve CODE`。将 `CODE` 替换为自己页面显示的配对码。已放入 PATH 时可直接使用页面中的命令。配对码 3 分钟有效，只接受自己刚打开的页面。
3. 登录有效期为 12 小时。使用顶部帮助菜单的 **Sign out** 注销。更换项目列表、对象清单内容或反代来源可能需要重新配对。

可执行文件内含前端，运行时无需 Node、Rust 或 Herdr。省略项目时使用当前目录，例如在指定项目中通过 PATH 运行 `opendeck --port 8080`。请勿从整个主目录启动。状态目录默认为 `~/.opendeck`，仅当前用户可访问，必须与项目分开。若自定义 `--state-dir` 或 `OPENDECK_STATE`，启动、配对、查询、重启和退出都使用同一目录。建议选择路径短的本地目录，以免超过系统 Unix Socket 路径上限。

**授权浏览器可以启动真实 shell，拥有该系统用户的权限。** 文件 API 限制在项目内。终端可以访问该用户能访问的其他路径。仅用于单人可信环境，不要把浏览器权限分享给他人。不要让不可信用户控制项目或状态目录。

## 在工作台中

- **Files** 按层读取目录，每次至多检查 200 项。按名称或路径搜索时才遍历，跳过 `.git`、`node_modules`、`.venv`、`target` 和 `.cache`，最多显示 200 个结果。超时或目录游标已失效时重新加载。
- **JSONL** 默认先读 80 行。点击行查看字段、原文或关联媒体。关闭新标签可返回最近的来源。打开 **Index & statistics** 后可按物理行号跳转。字段筛选支持 `meta.label`、`items.0.name` 等路径和精确值。全文包含匹配忽略大小写。筛选展示前 100 个命中以内的受限预览，计数以扫描范围为准。随机抽样对全文件或当前条件的命中行等概率选一条。
- **读取上限** 每次分页处理至多 8 MiB 解压后数据，原文累计约 1 MiB 即停止追加行。单行保留前 128 KiB，超长行不参与条件匹配。坏行可看原文。极长行可能需多次翻页才到下一行。压缩流与不支持 Range 的来源需要从头读到当前位置。后台扫描最多两个，并支持取消。正在阻塞的底层读取需等待返回。
- **文档** Markdown 支持相对图片、表格、代码和 Mermaid。HTML 在禁脚本的沙盒中显示。JSON 支持展开。CSV 和 TSV 用首行做表头，每页 100 行，预览最多 150 列。PDF 按页渲染。音视频解码能力由浏览器决定。刷新可读取新生成的文件。
- **源码与对照** 仅完整载入、至多 2 MiB 的 UTF-8 文本可编辑。大文本可分段阅读。保存前检查磁盘版本。如遇冲突，先查看 **Compare** 并保留自己的修改。**Diff** 需要主机上有 Git 和已提交的文件，工作区文件上限 1 MiB。切换项目前保存草稿，未保存的正文不写入浏览器持久存储。
- **Sessions** 通过加号新建 Shell、Codex、Claude Code、OpenCode 或 Herdr。需在主机自行安装所需 CLI。其他交互程序可直接在 Shell 中运行。终端可放到右侧、底部或中间。点击终端中的文件路径可打开项目文件，工作目录不明时手工确认。新客户端默认只读，可手动接管输入和尺寸。断开视图不会结束程序，停止按钮会终止所选进程。
- **状态** 响铃显示 Alert，支持 OSC 133 的 shell 可显示提示符或运行状态，退出后显示结果。没有可靠信号时只显示存活时间。完整 Herdr 界面由主机上的 CLI 提供，内部窗格由 Herdr 管理。

### 挂载盘、压缩数据与只读对象

挂载路径直接作为项目目录。支持 `.jsonl`、`.ndjson` 及其 gzip 和 Zstandard 压缩形式。可用 `--objects /private/path/objects.json` 指定一份放在项目外的清单。请限制文件权限，示例使用占位域名。

```json
{
  "train.jsonl": "https://storage.example.org/sample/train.jsonl",
  "val.jsonl.zst": "https://storage.example.org/sample/val.jsonl.zst"
}
```

只填写自己信任的最终 HTTPS 地址，可用短时签名 URL。明文 HTTP 仅允许回环地址。服务端不跟随重定向，要求 ETag 或 Last-Modified。浏览器看到的是别名。清单对本次启动的全部项目可用。直连对象中的相对媒体不自动获取，图文数据集建议挂载为普通项目。对象换版时刷新，签名到期时更新清单并重启 Web。

## 远程访问

在主机上启动 OpenDeck。浏览器所在电脑只需转发一个端口，配对仍在主机上执行。

```sh
ssh -N -L 127.0.0.1:18080:127.0.0.1:8080 user@host
```

打开 [http://127.0.0.1:18080](http://127.0.0.1:18080)。Web 只监听主机回环地址。远程主机的登录会话清理、休眠或服务管理器可能影响进程存活，请先用临时会话演练。

使用可信 HTTPS 反向代理时，传入精确来源，例如 `./opendeck serve /path/to/project --origin https://deck.example.org`。使用独立域名根路径，无尾斜杠。代理到 `127.0.0.1:8080`，保留外部 Host、Origin 和 Range，转发 WebSocket Upgrade 与 Connection，禁用私有响应的代理缓存。只通过配置的 HTTPS 地址访问，限制代理入口的访问范围。

## 更新与故障处理

1. `./opendeck status` 查看守护进程和活跃数量。关闭浏览器或按 Ctrl+C 停止前台 Web 后，守护进程仍持有 PTY。
2. 保留旧文件。将新文件放在另一个路径，用相同状态目录、项目参数和临时端口试启。兼容时新 Web 连接旧守护进程。核对会话后停止临时 Web 和旧 Web，再在原端口启动新版。
3. 协议不兼容时保留旧版继续使用。等任务都结束，再关闭 Web，执行旧版 `./opendeck retire`，用新版启动。活跃会话会阻止 retire。不要删除正在使用的状态目录或 Socket。
4. 守护进程保留启动时的 PATH 和环境。找不到刚安装的 CLI 时可先在 Shell 中运行其绝对路径，等守护进程空闲后再更新环境。
5. 重连恢复终端当前屏幕，滚动历史有上限。Web 重启会中断后台扫描，内存索引需重建。主机重启、守护进程退出或操作系统终止整个用户进程组时无法保留原进程。
