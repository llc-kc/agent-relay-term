# Agent Relay Term

Windows 11 / Ubuntu 的 SSH 桌面原型，支持已保存的 SSH 会话、WSL 发行版和 Linux 本机终端。用户可以把已登录标签页中的 Bash 暂时交给同机 Agent，在原终端同时看到 Agent 的命令和输出。第一阶段设计见 [方案文档](docs/phase1-design.md)。

## 使用

1. 点击 **新建 SSH**，填写标签名、主机、端口和用户名。使用私钥时选定 OpenSSH 私钥文件。第一次连接请核对服务器指纹。
2. 登录对话框支持勾选 **记住此凭据**。密码与加密私钥的口令在成功认证后交由系统密钥库加密保存。私钥文件保留在原位置，应用保存文件路径。Linux 密钥库不可用时仍可手动登录。一次性验证码不会被记住。
3. 关闭标签页后，SSH 配置仍在左侧。每次双击保存项都会新开一个独立的 SSH 标签页。用标签页的 **连接** 按钮可在原标签页重连。会话旁的清除凭据按钮可移除已保存密码或口令，删除会话会同时移除配置和已保存凭据。
4. Windows 的 **WSL 发行版**区自动列出本机已安装的发行版，每次双击都会新开一个对应默认用户的 shell。安装新发行版后可点刷新。Ubuntu 的 **本地终端**区也可双击打开独立的本机登录 shell。
5. SSH、WSL 和 Ubuntu 本机标签页均可独立接入 Agent。在空闲的 Bash 提示符点击 **交给 Agent**。应用会在当前 Bash 中完成交接，并复制一次性接入命令。需要换一条接入命令时，点击 **复制接入命令**。点击本身即授权持有码的 Agent 接入当前页。把命令发给运行在桌面应用宿主系统上的 Agent，它可以直接接入。授权绑定到该标签页的当前会话，可在该页随时收回。若默认 shell 不是 Bash，请先运行 bash。点击顶部 **Agent 执行记录** 查看当前标签页的实时记录，或点击 **历史记录** 查看归档。侧栏默认收起，可点右上角的 **×** 关闭。
6. 在终端里用鼠标选中文字会自动复制到系统剪贴板，右键粘贴到当前终端。

CLI 的 connect 返回 lease。Agent 在当前 CLI 进程环境中设置 RELAY_LEASE 后，可以执行下表操作。

| CLI 参数 | 作用 |
| --- | --- |
| `connect CODE` | 一次性配对，返回 lease 和会话信息。 |
| `current` | 查询本次授权绑定的标签页及连接状态。 |
| `exec request-1 "pwd"` | 提交命令，返回 executionId。相同请求 ID 和命令可重复查回同一次执行。 |
| `exec request-2 --stdin` | 从 CLI 的 stdin 读取命令，适合避免本地 shell 转义。 |
| `events EXECUTION_ID 0 --follow` | 从游标 0 订阅 JSONL 事件直到有终态。 |
| `result EXECUTION_ID` | 查询状态、退出码及末尾输出。 |
| `cancel EXECUTION_ID` | 请求中断正在运行的命令。 |

安装版接入命令给出随应用安装的 CLI 绝对路径，后续操作沿用同一前缀。开发版前缀是 `node cli/relay.cjs`。保留 lease 在 Agent 的本地执行环境。CLI 只接受本机 IPC，端点信息放在当前用户自己的应用数据目录中。日志记录 Agent 提交的完整命令，避免把密码与令牌作为命令参数。

## 接入有效期

在可执行文件旁编辑 config.yaml。两项均为正整数秒数，接入码从复制时计时，Agent 授权从成功接入时计时。

    pairingCodeTtlSeconds: 120
    agentLeaseTtlSeconds: 900

每次复制接入命令时读取配置。新值应用于新生成的码和使用该码取得的授权。

## 构建

使用 Node.js 24，在对应的操作系统内运行。

```sh
npm ci
npm start
npm test
```

- Windows x64 在 PowerShell 中运行 `./scripts/rebuild-windows-unpacked.ps1`。默认可执行文件位于 `dist/win-unpacked/Agent Relay Term.exe`。
- Linux x64 运行 `./scripts/rebuild-linux-unpacked.sh`。默认可执行文件位于 `dist/linux-unpacked/agent-relay-term`。
- 脚本保留已有的 config.yaml。已有应用正在运行时，脚本会把新版输出到同级目录并打印路径。分发时保留整个解包目录。
- 构建产物输出在 `dist/`。Windows 的 WSL 入口需要系统已启用 WSL 并安装至少一个发行版。没有可用的 node-pty 预构建时需要本机原生工具链。

当前原型支持非交互 Agent 命令，每条命令上限 2800 UTF-8 字节，每次执行保存最多约 1 MiB 输出。Bash 交接期间同一标签页对手工输入锁定。断线或无法确认中断时，从历史核对已经收到的输出，再重新连接。集群运维流程、Windows/WSL 互操作、历史导出和删除留待后续验收。
