# Agent Relay Term 第一阶段方案设计

状态：第一阶段设计基线。当前原型的操作步骤、构建命令和范围见 [README](../README.md)。

## 0. 0.2 更新

SSH 连接配置和打开的标签页已拆开。保存项可双击重连，密码及私钥口令通过 Electron safeStorage 的系统加密后端保存。SSH 传输由 ssh2 直接打开远程 PTY，并在发送凭据前校验应用已信任的主机公钥。Windows 从系统枚举 WSL 发行版，Linux 提供本机登录 shell，两者均复用原生 PTY 和终端渲染。下文保留第一阶段方案基线。实现参考 [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)、[Windows WSL 命令](https://learn.microsoft.com/en-us/windows/wsl/basic-commands) 和 [ssh2](https://github.com/mscdex/ssh2)。

## 1. 实证锚点与目标

- 目标仓库位于 `/mnt/d/codes/agent-relay-term`，当前 Git 跟踪 README 和 LICENSE。应用独立运行，桌面功能无需连接 LLM Agent 即可使用。
- 首版目标为 Windows 11 x64 和 Ubuntu 24.04 LTS x64。提供可安装的图形应用，支持 SSH 密码、私钥及私钥口令，支持手工新建、命名、切换、关闭和重连 SSH 标签页。
- 核心验收场景是用户在标签页中登录跳板机，执行 `cd` 和 `export` 后，将当前 shell 交给 Agent。Agent 在同一条 SSH 会话里执行命令，继承当前目录和已导出的环境，用户同时看到命令、输出和运行状态，结束后可接回终端并查询历史。
- 后续在用户授权的测试集群中，从跳板机执行 Kubernetes 部署、等待 rollout、进入指定 Pod 容器执行 pip 安装和性能评测。首版提供通用会话能力，部署流程作为下一阶段验收。

## 2. 硬条款

1. 每个在线标签页持有一个本地 PTY、一个 OpenSSH 客户端进程和一条交互式远端会话。标签页名可修改，`tabId` 保持稳定。重连创建新的 `sessionId`，旧授权和在途命令不会迁移。
2. 用户决定何时把当前标签页交给 Agent。授权绑定 Agent、`tabId`、`sessionId`、当前 shell 接管代次和有效期。焦点只用于发现当前页，执行请求必须携带绑定，切页或重命名不会改变目标。
3. 同一标签页同一时刻只有一个写入方，Agent 命令串行执行。用户可以继续看输出、复制文本、切换标签页，或在当前页中断、收回控制。其他标签页可照常手工操作。
4. 命令成功以匹配的结束帧与退出码为准。断线、结束帧缺失或中断状态不明时，记录结果未知并停止发新命令。应用不自动重试已提交的 SSH 命令。
5. Agent 命令与状态在 GUI 实时呈现并进入本地历史。SSH 认证输入、私钥、私钥口令、Agent 授权令牌和原始按键流均不进入历史。终端输出本身仍可能包含敏感数据，因此录制范围在界面上可见，文件保存在当前用户的应用数据目录。
6. 桌面应用无内置模型依赖。首版由外部 Agent 通过本机 CLI 接入，仅可访问用户授予的会话。连接未验证的主机、授权已过期、会话处于登录或状态未知时，拒绝执行请求。

## 3. 架构与桌面交互

| 部件 | 方案 |
| --- | --- |
| 桌面界面 | Electron + TypeScript + xterm.js。顶部标签栏展示名称、SSH 连接和控制状态，主体为终端，侧栏按 Agent 命令显示状态、退出码和历史。命令行和输出区可从历史定位到同一条记录。 |
| SSH 与 PTY | Electron 主进程通过 `node-pty` 启动系统 OpenSSH，Windows 使用 ConPTY，Ubuntu 使用原生 PTY。两端按参数数组启动 ssh，处理终端尺寸同步、交互输入和实时输出。保留 OpenSSH 的密码及私钥口令交互。 |
| 主进程 | 管理标签页、PTY、SSH 连接、Agent 授权、事件写入和本机 CLI 接口。渲染进程使用沙箱、上下文隔离和窄 IPC。终端输出按不可信文本处理，剪贴板写入和外部链接等宿主动作由应用控制。 |
| 存储 | 保存非敏感连接配置及标签页布局，包括名称、主机、端口、用户名和可选私钥路径。应用或 SSH 退出后，旧标签页可显示历史并手动重连。首版每次由用户输入密码或密钥口令。 |
| 打包 | Electron Builder 在各自平台构建。Windows 交付 NSIS `.exe` 安装器，安装后可从开始菜单启动。Ubuntu 交付 `.deb`，安装后可从应用菜单启动。安装包启动时检查系统 OpenSSH，缺失时给出明确提示。 |

主机校验走应用数据目录里的 OpenSSH `known_hosts`。初次连接由用户核对指纹后确认，已知指纹变化时阻止连接并说明原因。首版支持直接登录跳板机。通过 `ProxyJump` 直达其他 SSH 目标列为后续兼容项，集群流程可直接在已经登录的跳板机运行 `kubectl`。私钥保留原路径，应用不复制密钥文件。GUI 采用独立的标签页和执行侧栏布局。

## 4. 同一 Shell 的人机交接

手工终端支持服务器提供的常规交互环境。Agent 接管首版支持远端 Bash。用户先登录并停在目标 Bash 提示符，然后执行界面明确展示的初始化操作，将应用提供的 Bash 集成载入当前 shell。集成由用户主动启用，可按会话退出。首版原型需要证明这一步保留当前目录和环境，且没有启动一条替代 SSH 会话。

每条 Agent 命令使用独立执行 ID。Bash 集成在现有 shell 中顺序接收命令，写出开始帧、真实的终端输出、带退出码的结束帧及下一次就绪信号。主进程解析帧时保留跨输出块的残片，按本次交接和执行 ID 关联事件，从用户可见输出中移除协议帧。终端数据和控制帧共享 PTY 流，该协议依赖受信的远端 Bash 环境。普通输出可能包含 ANSI 转义、类似提示符的文本和异步后台输出，界面保持终端行为，Agent 结果按开始到结束的区间归档，可能包含该区间内的异步输出。PTY 输出为合并流。

| 场景 | 行为 |
| --- | --- |
| Agent 接管时终端在登录、编辑器或交互程序中 | 等用户回到受支持的 Bash 并完成就绪握手。接管使用显式操作及就绪帧判定。 |
| Agent 命令等待 stdin | 首版按非交互命令执行，关闭命令的普通 stdin。需要密码、交互编辑或全屏程序时切回用户，之后重新接管。 |
| 用户收回、Agent 调用取消或租约到期 | 撤销后续输入权限，向在途命令请求中断。收到与本次执行匹配的退出、就绪事件后才恢复正常交互。无法确认时显示结果未知，用户可重新同步或重连。切换写入方时清理前一方未提交的输入。 |
| SSH 断线、shell 被替换或命令触发嵌套交互 | 失效当前绑定，保留已收到的日志和结果未知状态。新 shell 如需 Agent 控制，由用户重新交接。 |

控制状态使用 `manual`、`agent_ready`、`agent_running`、`recovering` 和 `disconnected`。命令状态使用 `accepted`、`running`、`succeeded`、`failed`、`cancelled` 和 `unknown`。只有确认中断才记为 `cancelled`。客户端查询超时与远端执行结束分别记录。

## 5. Agent 接口与日志

CLI 通过当前用户可访问的本机 IPC 连接桌面主进程。Ubuntu 使用用户私有目录中的 Unix socket，Windows 使用随机地址的命名管道，每次请求验证用户私有应用目录中的启动密钥。Windows 上的 WSL Agent 可尝试经 WSL 互操作调用 Windows CLI，此链路列入兼容性验证。授权由桌面 GUI 显式发放，可撤回，到期自动失效。CLI 以结构化 JSON 返回响应，流式订阅使用 JSON Lines。首版 API 如下。

| 操作 | 输入与结果 |
| --- | --- |
| `tab current` | 返回用户授权范围内的当前标签页摘要，包含 ID、名称、连接状态和控制状态。 |
| `exec` | 提交明确的 `tabId`、`sessionId`、授权、`requestId` 和命令。接受后返回 `executionId`。重复请求返回同一执行引用，复用请求 ID 提交不同命令时报错。 |
| `events` | 以 `executionId` 和事件游标订阅命令、输出及进度，可断开后续读。 |
| `result` | 读取终态、退出码、开始/结束时间、输出尾部、是否截断及历史引用。 |
| `cancel` | 请求中断绑定会话中的当前执行，返回请求状态。最终是否中断通过事件或结果查询。 |

命令接收记录先写入历史，再向 PTY 提交。主进程崩溃后，历史中的未终止记录恢复为结果未知。命令和输出按会话存入带单调序号的 JSONL，同一事件流驱动 GUI、CLI 和历史。输出较大时采用分块、限长内存缓存与磁盘配额，发生截断时记录范围和原因，终态单独保留。Agent 命令历史默认开启。手工会话可在认证结束后选择录制终端可见输出，进入认证或敏感输入前可以暂停。产品提供本地历史按标签页和执行筛选、导出及删除。输入敏感参数时应通过产品支持的敏感输入流程或远程凭据设施，屏幕输出中的敏感数据由用户按需暂停录制和管理历史。

## 6. 施工波次与验收

| 波次 | 交付 | 通过条件 |
| --- | --- | --- |
| A · 双平台骨架 | Electron、xterm.js、node-pty、系统 OpenSSH、最小安装包 | Windows 11 与 Ubuntu 24.04 各自安装并打开 GUI，用临时 OpenSSH 服务手工登录，验证密码、带口令私钥、主机指纹变化和窗口缩放。 |
| B · 人工会话 | 创建、命名、切换、关闭及重连标签页，保存配置和布局 | 同时登录两个会话，分别运行命令。改名和后台输出不串页，重连保持标签页名并分配新会话 ID。 |
| C · Agent 闭环 | Bash 交接、授权、CLI、实时事件和历史 | 用户在跳板机先设置 cwd 和环境，Agent 读取当前标签页并运行成功、失败、慢输出命令。切页后仍写入原页，验证撤销、重复请求、输出超限、断线和认证凭据不落盘。 |
| D · Kubernetes 验收 | 基于同一 CLI 的上线前测试流程 | 在授权测试集群上确认 context、namespace、RBAC 和目标容器，检查部署变更并由用户确认，执行部署与 rollout，使用非交互 `kubectl exec` 在指定容器中安装固定版本依赖并运行基准，记录版本、参数、耗时和结果。 |

Kubernetes 首条闭环建议使用专用测试工作负载，并为每条指令显式提供 context、namespace 和目标容器。临时实验中的 pip 安装可以使用独立虚拟环境或约定的可写目录。需要可复现的评测时将依赖固化到镜像。Pod 被替换或连接中途失败时，先重新读取集群状态，再决定后续动作。部署确认属于运维流程，实际权限由目标集群 RBAC 执行，通用 shell 授权继承远端账号已有权限。

## 7. 风险与挂账

- **共享 PTY 的结果归属。** 验证分块、ANSI、后台输出、控制帧和断线恢复。依赖远端可信以及 Bash 集成持续有效。首波原型应先证明同 shell、返回码和中断三项，再冻结协议。
- **双平台原生依赖。** Electron 与 node-pty 绑定的构建和打包，在两个原生环境分别证明。Windows 签名所需的发布身份、ARM64、AppImage 和自动更新留待后续发布规划。
- **输出与模型输入。** 远端输出是任务数据，可能含诱导指令或敏感信息。Agent 侧不得据此扩大授权范围，应用侧只按用户授予的会话执行。
- **后续兼容。** 原生 MCP 适配器、更多远端 shell、`ProxyJump` 配置界面、GUI 跨进程 SSH 恢复、交互式 Pod shell 内再次交接及基准产物下载分别后续评估。首版使用可被现有 Agent 调用的本地 CLI。

## 8. 参考锚点

- PTY 和平台支持见 [node-pty](https://github.com/microsoft/node-pty) 与 [xterm.js 终端编码文档](https://xtermjs.org/docs/guides/encoding/)。
- SSH 参数和主机校验见 [OpenSSH 客户端手册](https://man.openbsd.org/ssh.1) 与 [OpenSSH 配置手册](https://man.openbsd.org/ssh_config.5)。
- 桌面进程隔离见 [Electron 安全文档](https://www.electronjs.org/docs/latest/tutorial/security/)。原设计参考 [Windows 安装器](https://www.electronforge.io/config/makers/squirrel.windows) 与 [Ubuntu DEB 打包](https://www.electronforge.io/config/makers/deb)，原型安装产物由 Electron Builder 生成。
- 集群操作见 [kubectl auth can-i](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_auth/kubectl_auth_can-i/)、[kubectl rollout status](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_rollout/kubectl_rollout_status/) 和 [kubectl exec](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_exec/)。
