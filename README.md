# <img src="src/icon.png" width="40" height="40" align="absmiddle" alt=""> Agent Relay Term

Agent Relay Term 是面向 Windows 11 和 Ubuntu 的桌面终端，支持 SSH、WSL 和 Linux 本机会话。用户可以把当前标签页中的 Bash 暂时交给同一台宿主机上的 Agent，并在原终端查看 Agent 的命令和输出。

解决的痛点：agent可以在本地shell上执行命令，但是无法在远端没有agent环境的机器进行执行。当我们从本地shell登录到远端机器后，只能人工在shell界面进行命令执行，而这个工具使得agent具备在远端没有agent环境的前提下进行执行命令。

## 终端会话

每个标签页拥有独立的终端会话。同一份 SSH 配置可以打开多个标签页。SSH 配置保存连接信息和私钥路径，用户选择记住的密码和私钥口令由系统密钥库管理。Windows 上的 WSL 会话使用发行版的默认用户，Ubuntu 本机会话使用本机登录 shell。

## Agent 授权与执行

用户在空闲的 Bash 标签页选择 **交给 Agent** 后，应用等待 Bash 确认就绪，然后生成并复制含一次性配对码的接入命令。宿主机上的 Agent 通过本机进程间通信向桌面应用兑换执行授权（lease）。授权绑定该标签页的当前会话，用户可随时收回。交接期间，该标签页的手工输入会暂时锁定。

接入码从签发时开始计时，执行授权从配对成功时开始计时。应用每次签发接入码时读取可执行文件旁的 `config.yaml`，由 `pairingCodeTtlSeconds` 和 `agentLeaseTtlSeconds` 分别指定两个有效期。

同一次交接中，重复点击 **复制接入命令** 始终复制原接入码，不刷新有效期，即使接入码已经过期也是如此。过期后必须先收回控制，再次交给 Agent 才能签发新接入码；已经兑换执行授权的接入码不能再次使用。

`agentNodeTimeoutSeconds` 配置 Codex Node 工具单次 Relay 调用的超时，默认 180 秒。与接入命令使用相同的 CLI 前缀运行 `settings`，即可在接入前读取 `nodeTimeoutMs`。Agent 将该值作为 Node 工具的 `timeout_ms` 参数。保存配置后，下次查询 `settings` 即可读取新值。

桌面应用把 Agent 提交的非交互命令交由该会话中的 Bash 执行，并记录输出与退出状态。每条命令最长 2800 个 UTF-8 字节，每次执行最多保留约 1 MiB 输出。

## 上传文件

SSH 标签页交接成功后，使用同一个 CLI 前缀及 `RELAY_LEASE` 上传本地文件。

```bash
sh /path/to/resources/relay-cli/relay.sh upload -- ./changes.patch /home/user/changes.patch
```

Windows 使用接入命令中的 `relay.cmd`。目标必须是远端绝对文件路径，父目录须已存在。上传复用该标签页的原始 SSH 连接和登录用户，服务端需启用 SFTP。目标路径由 SFTP 解析；即使 Bash 切换了目录、用户或 SSH 主机，上传仍使用原始连接。WSL 和本机标签页不支持该命令。

文件先流式写入目标目录中的临时文件，完整写入后再发布。同名目标会导致上传失败。CLI 成功时输出包含 `status`、`remotePath` 和 `bytes` 的 JSON。交接被撤销、过期或连接中断时，上传会停止，并在 SFTP 仍可用时清理临时文件。如果连接恰好在发布时断开，先核对远端目标再重试。

## 执行记录

应用启动时在可执行文件同目录自动创建 `agent-relay-term-logs`（开发模式下位于项目根目录）。每次打开或重连会话时，会在该目录创建 `relay-*.jsonl`，记录人工输入的命令、Agent 提交的完整命令和执行状态，以及交接和授权的生命周期。**Agent 执行记录**显示当前标签页的实时事件，**历史记录**也可查看旧位置的日志。

上传历史记录远端路径、文件字节数和结果。

人工命令采集依赖当前交互式 Bash 的命令历史和 `PS0`。应用会启用该会话的命令历史并清除历史忽略规则。采集范围为当前 Bash 中保留这些设置的命令。

## 构建
可以让agent帮你构建

[Agent 操作与项目维护指南](.agents/skills/agent-relay-term/SKILL.md)
