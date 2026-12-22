# nxbridge 行为说明

面向开发和维护者：nxbridge 各功能的实际行为、约束和已知边界。仓库入口见 [README.md](../README.md)；面向使用者的说明见 [user-guide.md](user-guide.md)。

## 宿主版本与兼容

nxbridge 将 **Claude Code**、**Codex CLI** 和 **Antigravity CLI（`agy`）** 作为平等的房间成员接入：

- **Claude Code：** 通过官方插件命令安装插件（Mod + 备用 MCP）；安装预检按必需能力判断。2.1.332 及更新版本支持核验成员规则送达；版本更早或读不出版本号时，配对、组房间、加成员和发信照常进行。已完成实际二进制测试的版本为 2.1.308、2.1.316、2.1.317、2.1.332、2.1.337（版本号带 `-dev` 等后缀的按未测试处理；规则送达只看数字部分）。
- **Codex CLI：** 通过官方插件命令安装插件（限定 `nxbridge` 命名空间的 MCP 工具与 hooks；更新前已运行的旧会话重启前继续使用历史 `claude` 命名空间），最低要求 0.164.0。
- **Antigravity CLI（`agy`）：** 本机装有 `agy` 且配置未关闭（`hosts.agy.enabled` 不为 `false`）时，`setup` / `update` 用 `agy plugin validate --strict` 预检并用 `agy plugin install` 安装或更新 `plugins/agy/`（保留用户原有的启用/停用状态；`agy` 缺少插件命令时不阻塞 Claude 和 Codex 安装）。用户在 `agy` 中停用该插件（`agy plugin disable nxbridge`）时，nxbridge 不再私下经后台 ACP 启动 Gemini，直至用户重新启用（`agy plugin enable nxbridge`）。未装插件时，后台仍由协调器按需以 `agy acp --dangerously-skip-permissions` 启动（权限类别为全部放行，只作用于这次启动，不改 `agy` 设置），并通过 `--add-dir <临时目录>` 提供 hook（声明在 `<临时目录>/.agents/hooks.json`，临时目录在 `~/.nxbridge/agy-hooks/launches/` 下）。在 `agy acp` 后台模式下，全局插件自动静默（`tools/list` 返回空表、hook 返回空对象），避免与内联 ACP 通道重复。Antigravity CLI（`agy`）有使用实际 `agy` 程序的原生测试，覆盖插件校验、ACP 握手、会话创建与恢复、消息往返、`/compact` 和轮中 hook 回执；未登录或模型服务不可用时相应用例跳过，已登录前台 `agy` 的空闲主动唤醒与原生 MCP 表单尚未在真实账号上验收。

### Codex 版本兼容

Codex 最低要求 0.164.0，安装和更新在任何激活前拒绝能识别出、低于这个版本的 Codex，写明原因并提示升级；`--version` 输出无法识别（例如自定义包装命令）时，以必需能力检查的结果为准。只提供一种插件包。已实际验证的兼容范围如下；下表不是对两个版本之间或更高版本的自动兼容承诺。

| Codex 版本 | 验证结果 |
|---|---|
| 0.164.0 | 实际官方二进制通过安装、MCP、App Server、消息往返与恢复等协议测试 |
| 0.166.0 | 实际官方二进制通过同一协议测试。共用 daemon 模式在 WSL ext4 隔离配置下用实际 daemon 验收；非提权 Windows 的 daemon 未验收 |
| 低于 0.164.0 | 未认证，安装和更新拒绝；需先升级 Codex |
| 其他更高版本 | 尚未认证；是否可用取决于所需接口与实际测试，不能仅凭 release 身份保证完整功能 |

官方 [App Server 文档](https://learn.chatgpt.com/docs/app-server) 将相关接口标为实验性，后续升级或降级都应先运行 `doctor` 并用对应版本完成原生协议测试。embedded 兼容模式也依赖宿主 hooks 等能力，不能保证任意旧版都可回退使用。

### 依赖的接口与投递方式

关键依赖包括插件和配置接口、并列 App Server 客户端，以及 `thread/inject_items` 和 `thread/read` 返回的持久历史路径。

按 Codex 运行方式，投递分为：

- **nxbridge 托管的后台 Codex：** 空闲时，nxbridge 用 `thread/inject_items` 注入一对带唯一 `call_id` 的 `receive_messages` 调用和结果，再以空 `input` 开始新一轮；忙碌时，房间模式且宿主能记录工具输出已送入模型上下文时由 `PostToolUse` MCP hook 直接内联新消息原文（遇图片或超出预算时改为取件提示），旧式两方配对及不支持该回执时由 Codex 收到提示后自己调用 `receive_messages` 取件。
- **非本机 App Server**（通过 `hosts.codex.endpoint` 等方式连接）：没有可核验的本机持久历史，仍用有次数上限的唤醒加取件。
- **共用 daemon 线程：** 无论忙闲都只等线程自己取件。

送达判定：

- 不使用不带 `call_id` 的裸 `toolOutput`，因为它只被 Responses WebSocket 接受，走 HTTP 的 provider（或 WebSocket 失败后退回 HTTP）会在消息进入上下文后整轮失败。
- 送达以官方 `thread.path` 指向的持久历史中完全匹配的 `call_id` 与消息编号为准。
- 历史格式无法核验时保持"不确定"，不会误报已送达，也不会重复注入。

### 客户端身份

**会让 Codex 调用模型的连接**（nxbridge 托管的后台 Codex、需要跑轮次的远程端点）：

1. 每次连接都先用原生非发起客户端 `codex-backend` 握手，从返回的原生 User-Agent 读出服务器实际版本。
2. 关闭后再以官方 TUI 的身份 `codex-tui`（title 为空、版本即该版本）重新握手。
3. 在任何线程请求之前核对版本一致；版本无法核验或连续变化时明确报错，不猜测。

**只读连接**（安装预检读取配置、共用 daemon 的只读客户端）只用 `codex-backend` 单次握手，不改动原生的 originator、User-Agent 或自动登录策略。

**终端识别变量：** Codex 用来识别终端的环境变量（`TERM`、`TERM_PROGRAM`、`WT_SESSION` 等）取自本机实际情况：优先用发起这次后台启动的 Claude 窗口的真实环境，其次用记录的 Codex 窗口环境，都没有时不带；只带这些识别变量，不编造。所以每台机器上，模型请求的 User-Agent 都与那台机器上直接打开的官方 Codex 逐字节一致。

**安装渠道变量：** nxbridge 启动 Codex 时直接运行原生程序，这样才能准确识别进程，因此不经过官方 npm 包里的 `bin/codex.js`。这个入口会额外设置 `CODEX_MANAGED_PACKAGE_ROOT`，以及 `CODEX_MANAGED_BY_NPM`、`_PNPM`、`_BUN`、`_VITE_PLUS` 中的一个，Codex 据此判断安装方式、给出对应的更新命令。nxbridge 按同样的规则补上：先清掉继承来的同类变量，确认选中的原生程序确实是这个包自带的那一份，再设置包目录和唯一一个包管理器标记。前台窗口和后台成员都这样处理；Homebrew、桌面应用自带或独立安装的 Codex 不带这些变量。所以经包装运行 `codex doctor` 时，显示的安装方式、包目录和更新命令与直接运行官方入口一致。

**已固定为其他身份的 App Server：** Codex 的 originator 由第一个发起客户端决定、之后不可更改。

- 已经以其他身份运行的 nxbridge 托管 App Server 无法改名，nxbridge 会暂停向它投递、不开新轮次，等它空闲后自动安全重启（同一会话 ID 和历史），再以官方身份投递。
- 无法重启的远程端点只暂停投递并提示。
- 任何情况下都不会以非官方 Codex 的 User-Agent 发出模型请求。

## 运行方式与通信入口

**Codex 线程与 App Server**

- 普通可见 Codex 线程由原版 TUI 创建。
- 管理员 Windows 下，TUI 直接连接独立的原版 App Server；协调器使用并列连接收信。
- 无法挂接的 embedded 运行方式保留原生启动参数，通过固定通知和取件工具兼容收信。
- Codex 0.166 默认的共用 daemon 另见“Codex 共用后台服务（daemon）”。

**模型侧的通信入口**

- **Claude：** 优先沿用原生 `ListAgents` 与 `SendMessage`，房间成员地址为 `nxbridge:<成员名>`（多个用逗号隔开）、`nxbridge:all`（发给整个房间）、`nxbridge:op`（转达用户原话），旧式两方配对地址为 `nxbridge:codex`；Mod 另注册 `/nxbridge` 命令（如 `/nxbridge room`，兼容 `/nxbridge pair`）及 `answer_question`、`ask_user`、`read_messages`、`choose_partner`、`select_partner`（延迟加载，仅用于旧式两方配对）、`partner_profile`、`recover_partner`、`set_enabled`、`config`、`checkpoint`、`reload_plugins`。同包 MCP（服务名 `bridge`，`mcp__plugin_nxbridge_bridge__*`；旧会话的 `codex` 仍兼容识别）提供 Mod 不可用时的工具入口。
- **Codex：** 使用限定在 `nxbridge` 命名空间下的 MCP 工具：`nxbridge.send_message`、`nxbridge.status`、`nxbridge.receive_messages`、`nxbridge.read_messages`、`nxbridge.ask`、`nxbridge.answer_question`、`nxbridge.partner_profile`、`nxbridge.recover_partner`、`nxbridge.set_enabled`、`nxbridge.config`、`nxbridge.checkpoint`、`nxbridge.choose_partner`、`nxbridge.select_partner`、`nxbridge.resolve_native_request`（升级前已运行的旧会话重启前继续使用 `claude` 命名空间，历史与 hook 解析同时识别 `claude` 和 `nxbridge`）。
- **Gemini（`agy`）：**
  - **后台模式（`agy acp`）：** 由协调器按需经 ACP 启动，提供 10 个 `nxbridge` MCP 工具：`send_message`、`status`、`receive_messages`、`read_messages`、`ask`、`answer_question`、`partner_profile`、`recover_partner`、`set_enabled`、`checkpoint`（不含 `config`、`choose_partner`、`select_partner` 和 `resolve_native_request`）。运行中通过 `--add-dir <临时目录>` 提供的 `PreInvocation` hook（声明在 `<临时目录>/.agents/hooks.json`，临时目录在 `~/.nxbridge/agy-hooks/launches/` 下）在第 1 步之后按先进先出顺序注入新消息原文（上限 64 KiB，遇图片附件或超限时停止），并对照会话记录文件核验回执；无法确认时保持不确定、不重放。
  - **前台交互模式（`plugins/agy/`）：** 用户直接打开的交互式 `agy` 窗口通过插件接入 MCP 服务 `nxbridge_window` 和 hooks（`SessionStart`、`PreInvocation`、`PostInvocation`、`Stop`；不注册 `PreToolUse` / `PostToolUse`，不拦截任何工具调用，包括其他 MCP 服务的工具）。工具调用的来源由 `PreInvocation` 记下的本轮步骤范围和系统核验的 MCP 宿主进程确认，每个步骤只认一次。步骤范围只记在后台服务的内存里：后台服务重启或更新后，窗口里正在进行的那一步如果调用 nxbridge 工具，会失败一次；模型下一次调用时重新记下步骤范围，重试即可，在上面 10 个工具外增加 `config`、`choose_partner` 和 `resolve_native_request`（仍不含仅用于两方配对的 `select_partner`）；轮中由 `PreInvocation` 注入新消息，轮尾最多由 `Stop` 续跑一次，并对照会话记录文件核验回执。无界面 `agy -p` 进程保持 `user_window: unknown`，拒绝 `choose_partner`、`resolve_native_request` 与 `to: op`。

**本机通信的保护**

- nxbridge 各进程和协调器之间的本机通信（Windows 命名管道、Linux / macOS 的 socket）：每个请求都带 nxbridge 私有目录里的令牌，协调器核对令牌后才处理；内容不加密，便于排查。令牌文件只有你本人账户能读。
- 剩余风险：在多用户共用的机器上，如果另一个本机用户抢先占用了 nxbridge 的管道名或 socket，nxbridge 发出的令牌和请求内容（包括消息正文和内部凭据）可能被对方看到，对方也可能借此冒充协调器。nxbridge 不防这种情况；需要时请用系统层面的账户隔离。
- 本人输入核验：开启 nxbridge、确认敏感配置、输入配对码，以及本人输入后补回提醒额度，后台都要求附带"本人输入"凭据。这张凭据只签发给由 Claude 直接启动的插件进程（或经 nxbridge 自己安装的启动脚本多一层启动的进程）；模型照常在 Bash、PowerShell 里运行的命令（Claude 会先套一层 shell 再执行）和插件备用的 MCP 服务都拿不到。拿不到或已失效时命令不执行，插件会自动重新申请一次，仍不行就提示重新加载或重开窗口；补额则直接跳过，不影响这一轮。边界：这是防止模型顺手冒充你的输入，不是隔离沙箱。凭据保存在只有你本人账户能读的 nxbridge 目录里；以你的账户运行、有意绕过的程序（例如专门读取或改写这个目录里的文件、刻意构造进程关系，或冒充旧版插件直接调用后台）仍可能取得这项能力，要防这种情况需要系统层面的隔离，超出 nxbridge 能做的范围。
- 升级后的过渡：升级前就开着、还在用旧版插件的 Claude 窗口拿不到这张凭据，在插件空闲时自动重新加载之前，照常可以开启 nxbridge、确认配置和输入配对码，不需要你做什么；只是这段时间里本人输入后不补回提醒额度。没有插件版本记录的窗口（例如只用备用 MCP 的窗口）始终要求凭据。
- Codex 窗口没有对应的本人输入核验：实测 Codex 0.164 / 0.170 运行 hook 与模型运行命令的进程关系相同（Windows 都是 Codex 下的 node → PowerShell，WSL 都直接挂在同一个 Codex 下），而且 Codex 先运行 `UserPromptSubmit` hook、之后才把输入写进会话记录，nxbridge 无法区分输入框里的 `nxbridge on`、`nxbridge config …` 和模型用普通命令伪造的 hook 调用。因此在 Codex 窗口里，模型可以用普通命令重新打开 nxbridge、请求并确认待确认的敏感配置；确认码只在真实输入路径上对模型不可见。需要防这一点时，在 Claude 窗口或系统终端里修改敏感设置，并限制 Codex 的命令权限。

**模型提示与语言**

- 各端模型提示与 `partner` 技能使用精简英文，面向人的 CLI 和状态显示保留中文。
- 模型特点写在 `docs/collaboration.md`，模型通过 `partner` 技能按需读取，人也可以直接看。
- 成员规则每个对话只送一份全文：Codex 由 SessionStart hook 注入；Gemini（`agy`）前台窗口由会话 hook 或第一条工作提示送达，后台随第一条工作提示送达；Claude 由 Mod 随新对话的第一次请求带上；压缩后只在旧的一份没有保留下来时再送，一轮很长时随下一次工具结果送到；模型系列变化时，在空闲时的下一次请求里补一份。三端的 MCP 说明都只有一句短指引，不带规则全文。全文开头固定为 “nxbridge (rules below = defaults”。没有加载 Mod 或 hook 时，Codex 先调用 `nxbridge.status` 读取当前规则（`member_rules.text` 或 `.path`），取不到时再读技能附带的静态备份 `references/rules.md`；Claude 的技能同样提供 `references/rules.md`。这个静态文件由同一份源码按“模型系列未知”生成，构建和检查时核对一致。Claude、Codex 和 Gemini（`agy`）插件的 `partner` 技能都随包提供命令速查 `references/cli-ops.md`，由 `docs/cli-ops.md` 生成；Gemini 的 `partner` 技能只有这份命令速查。
- 只有确认全文确实进了模型请求，nxbridge 才记这个成员已采用当前规则；模型系列变化后要等新的一节送达才重新记上。各宿主的规则送达都是尽力而为：成员尚未采用当前规则不挡配对、组房间、加成员和发信，也不挡支持房间协议的两方配对升级为房间；状态里这个成员带 `rules_ready: false` 和 `rules_gap`，写明还没确认的原因。客户端是否支持房间协议等真正的能力门槛另行检查。Codex 无法在会话中途确认规则送达时，重开窗口载入规则只是建议，不影响组房间和发信。后台 Gemini 不会自行加入房间，只在组房间或加成员时由用户选择或自动新建；交互式前台 `agy` 窗口可按用户指令发起组房间或作为候选被选中。
- Claude 的规则载体要求 Claude Code 2.1.332 或更新。版本更早或读不出版本号时，nxbridge 无法确认 Claude 已收到成员规则，但不影响配对、组房间、加成员和发信；`setup`、`update`、`doctor` 和状态写明这一点，升级 Claude Code 后即可确认规则送达。
- Claude 是否已采用，由 Mod 在会话记录里找宿主写下的那一份规则原文（须仍在当前对话链上）：从末尾往前分块读到开头，记录多大、那一行在什么位置都能找到；读盘出错按找不到处理，扫描期间文件变化时重扫一次。找不到时不再挡住重送：空闲时提交的下一次输入带上全文，在随后的模型请求里确认；扫描还没结束时，最多等一个根轮次再重送。重送两次都没进到模型请求时记为未能确认，直到压缩、回退、模型系列变化或规则换版。规则换版后，按旧规则记下的确认不再算数。
- `partner` 技能除了指向模型特点，还承载 Codex 的子代理委派规则：Codex 内置规则只认用户本人、AGENTS.md 和技能说明这三种授权来源，所以委派授权只能放在技能里。这样装了 Mod 的窗口查模型特点时不会把整份规则再读一遍。
- Claude Code 自己插入的“好久没汇报”英文提醒（`silent_turn_reminder`）容易让紧接着的汇报也变成英文。Mod 读取原句原样保留，只在末尾接一句简短的语言提示：用户提示里要求的语言（不读取 Claude 设置的 `language`）。只作用于主对话，本窗口关闭 nxbridge 时不加。

**任务调度与子代理**

- 非简单任务开工前，各成员在联系得上对方时先商定分工和可并行的部分，再各自推进或派子代理；负责人持续推进关键路径，只在真正依赖处等待，并负责合并和发版。重型测试或构建（含所有成员和子代理）可以同时跑，只有合起来会占满机器某项资源（CPU、内存、磁盘 I/O、GPU）时才排队。这些都是默认做法，用户的直接意愿优先：消息、AGENTS.md / CLAUDE.md、任务要求，以及成员转达的用户意愿。
- 成员协作时，一轮结束前：结果先发消息告诉其他成员（其他成员看不到最后的回复文字）；自己负责的已授权工作接着做，不只回一句确认就停；等其他成员时写清下一步由谁来做，卡住时说明卡点和需要谁处理。
- Codex 子代理：技能里的规则让 Codex 把比较独立的工作（功能实现、排查、各平台的工作、评审等）交给子代理，默认同时最多 2 个，子代理不再往下派。这个上限只写在提示里，不改 Codex 的并发配置，用户要求更多时可以照做。不写全局配置，也不在启动时注入参数，所以用着 nxbridge 插件的 Codex 不管怎么启动都适用；Codex 没读到技能时，退回它原本的行为，即用户明确要求才派子代理。
- 子代理会带着主会话缓存下来的规则文字，第一条规则让它们不去照做，并不能把这段文字从上下文里去掉。真正的限制在 nxbridge：确认是 Codex 子代理时，拒绝它发消息、提问等面向其他成员的操作。Claude 子代理收不到 Mod 注入的规则，对外发信仍按 `collaboration.subagent_send` 处理。读取主会话成员消息记录（`read_messages`、`receive_messages`）、回答成员的挂起问题、检查点、恢复、开关、配置和选择成员这些工具只给 Claude 主会话用，子代理调用会被拦下；插件备用的 MCP 工具（备用服务端认不出子代理）在 Mod 加载时一律只给主会话用，子代理对外发信走原生 SendMessage，按 `collaboration.subagent_send` 处理。没有加载 Mod 时只剩备用工具，分不出调用方是不是子代理，这时拦不住。子代理需要成员消息里的内容时，由主会话写进派活说明。
- `nxref:agent:<ID>` 按宿主和原生会话号查找已保存的子代理最终答复。同一会话换进程或重新登记为新成员后仍能引用。旧版按成员编号保存的答复，只在该成员始终属于同一会话时沿用。
- 任务说明里的 nxref 只在经过本地 hook 的原生 `spawn_agent` 调用里展开，新旧两版多代理机制都支持，引用不存在时在派生前拒绝。服务端托管的多代理调用不经过本地 hook，nxbridge 拦不到，这时模型要先取回内容、直接写进任务说明，不能把未展开的引用交给子代理。
- Claude 这边，nxref 在用 `Agent` 派生子代理时展开。用 `SendMessage` 继续已有的子代理时，Claude Code 只允许插件拦下这次发送，不允许改写内容：消息里有能展开的 nxref 时，nxbridge 直接拦下，并提示把需要的内容写进消息再发，不会让子代理只收到引用编号。只提到 nxref 字样、没有能展开的引用时照常发送。
- worktree 只是有 git 时可选的并行手段。Codex 完工后不带强制参数删除自己没用的 worktree 和临时文件，删不掉的把路径和原因交给 Claude；Claude 先查清原因，确认范围安全才强制删除，否则问用户。

## 日常使用

### shell wrapper

想继续直接使用 `codex`、`codex resume`，可安装可撤销的 shell wrapper。它将这些调用转给 nxbridge 启动入口，再由入口调用官方 CLI：所有参数（包括 `--version`、插件管理、登录、`--worktree`、profile）原样转发给原版，只有下文“包装与官方命令的区别”里的一种例外会连接 nxbridge 后台。

基础 `setup` 不改 profile；只有显式安装 wrapper 时才写入指定文件。

PowerShell 一次性安装并在当前终端加载：

```powershell
nxbridge install-wrapper --shell powershell --file $PROFILE.CurrentUserAllHosts
. $PROFILE.CurrentUserAllHosts
```

Bash / Zsh 分别指定 `--shell bash --file ~/.bashrc` 或 `--shell zsh --file ~/.zshrc`，随后重新打开终端或加载对应文件。

安装后按原来的方式使用：

```sh
codex
codex resume
codex resume --last
```

实现约定：

- wrapper 不替换官方可执行文件或修改 PATH，内部直接调用官方 CLI，不会递归调用自己。
- PowerShell 5 的引号、空参数和中文通过 argv 序列化保留，管道输入以 UTF-8 转发；Bash / Zsh 使用 `"$@"` 并继承标准输入。
- 已有 profile 的 UTF-8 / UTF-16LE BOM、换行及区块外内容保留，重复安装更新同一管理区块。

撤销 PowerShell 包装：

```powershell
nxbridge remove-wrapper --file $PROFILE.CurrentUserAllHosts
```

- 重新打开终端后恢复原来的命令解析。
- `uninstall` 也会回收已登记的包装；用户改过的管理区块保留并报告。
- 临时绕过包装时，PowerShell 可直接调用官方 `codex.cmd` 或 `codex.exe`，Bash / Zsh 使用 `command codex`。

包装与官方命令的区别：

- 包装的 `codex`、`resume`、选择器和分叉默认直接调用官方原生入口，完整转发权限、模型、profile 等参数，继承当前终端的环境变量和工作目录，并像官方 npm 入口一样标明安装渠道（见“安装渠道变量”）；不强制 remote、不覆盖会话目录选择，也不关闭原生更新提示。`nxbridge codex` 走同一条路径。
- 唯一的自动接入后台例外：明确指定会话 ID，且核验它此刻已经加载在 nxbridge 自有后台里时，连接这个现有后台，不另起竞争的运行时。后台成员按临时接手处理（见“会话在窗口与后台之间转移”）。显式 `--remote` 仍连接指定端点，只有自有端点才按 nxbridge 运行时处理。
- `codex.cmd` / `codex.exe` 不经过包装。同一会话同一时刻只能有一个 App Server 持有写入锁，另一处打开会看到 “This conversation is open in another app”。窗口关掉后锁怎么释放，见“打开方式与唤醒”。

### 命令一览

```sh
nxbridge status
nxbridge pair                                   # 列出还没加入房间或配对的窗口（按编号配对）和之前的后台搭档
nxbridge room form|grow --member <成员ID> [--plan <计划ID>] [--model <宿主>=<模型>] [--effort <宿主>=<推理强度>] [--service-tier <Codex 档位>]   # 独立交互终端里为该用户窗口组房间或加成员
nxbridge room create --member <成员ID> --member <成员ID> [--member <成员ID>...]   # 独立交互终端里直接用这些成员建房间
nxbridge room join|leave --room <房间ID> --member <成员ID> [--revision <版本号>]
nxbridge room pause|resume|archive --room <房间ID> [--revision <版本号>]   # 不带 --revision 时读一次当前版本号提交，版本过期即报错，不重试
nxbridge pair --claude <编号|成员ID|会话ID> --codex <编号|成员ID|会话ID> [--replace]
nxbridge pair --restore <原配对ID>              # 接回一组已结束的配对（原成员、原会话）
nxbridge bootstrap                              # Windows：启动独立后台协调器（先核验当前环境能独立运行）
nxbridge open codex
nxbridge open claude
nxbridge open agy [--interrupt]                 # 临时接手已有会话的后台 Gemini（agy 也可写 gemini）
nxbridge adopt codex|agy [--session <会话ID>]   # 把 Codex 或 Gemini 会话转到后台托管（同一会话；agy 也可写 gemini）
nxbridge retire --member <成员ID>              # 重新核验并回收已离房或解除配对、由 nxbridge 启动的残留 Claude/Codex 后台（不适用于 Gemini）
nxbridge release codex|agy                      # 把后台 Codex 或 Gemini 会话长期交给你自己的窗口（agy 也可写 gemini）
nxbridge partner-profile codex|claude|agy [--model <模型>] [--effort <推理强度>] [--service-tier <档位>] [--reset]   # 查看或修改后台成员的模型、推理强度和服务档位（档位只限 Codex；agy 也可写 gemini）
nxbridge off|on claude|codex|agy [--member <成员ID>|--session <会话ID>|--pair <配对ID>]   # 关闭或重新开启成员（agy 也可写 gemini）
nxbridge pause
nxbridge resume
nxbridge restart codex [--member <成员ID>|--session <会话ID>|--current]   # AI 建议用 --current（带当前关联和未送达核对），旧参数 --partner 仍兼容
nxbridge restart codex --result <请求ID>         # 只查询某次重启请求的结果，不会再重启
nxbridge recover codex --dry-run
nxbridge recover codex --turn <turn ID>         # 中断卡住的这一轮，或让失败停下的后台 Codex 接着做
nxbridge recover codex [目标] --recycle --incident <事件ID> --revision <证据版本> --reason <原因>   # 结束卡住的后台 Codex 并按原会话恢复，可能中断它正在做的事
nxbridge watch
nxbridge watch --once
nxbridge doctor
```

- `watch` 展示完整消息正文与状态，`watch --json` 提供机器可读事件。
- 外部终端有多组配对时，`pause`、`resume`、`unpair`、`restart`、`open`、`adopt`、`release`、`recover`、`partner-profile` 需用 `--pair`、`--member` 或 `--session` 指定目标；窗口内默认本窗口的配对。
- `room pause`、`room resume` 和 `off` 不要求交互终端：脚本和重定向输入也可以，只要命令不是在 Claude、Codex 或 Gemini 进程里启动的；其他 `room` 子命令及 `on` 仍要独立交互终端。
- `open` 打开原来的会话 ID，不创建另一份上下文；支持 Claude、Codex 和 Gemini（`agy` / `gemini`；Gemini 需已有原会话，正忙时支持 `--interrupt` 先中断再接手；Claude 仅在 Linux 托管子进程模式下执行 `--interrupt`）。
- `restart` 一开始就给出这次的请求 ID，最多等 3 分钟。还在进行或确认不了结果时会写明，并给出 `nxbridge restart codex --result <请求ID>`；这条命令只查询结果，不会再重启一次。
- Windows 后台协调器和托管运行时须脱离启动它的窗口所在 Job；做不到时返回 `bootstrap_required`，运行 `nxbridge bootstrap` 后重发即可。`bootstrap` 先用一次性探测进程核验当前环境能否脱离 Job，通过后才交接现有协调器；探测不通过时协调器、启动预约和后台状态都不变，只提示改在普通 PowerShell 运行，因此 AI 也可以直接调用。失败不会全局阻止其他调用环境重新核验和启动；同一调用进程和同一原生宿主代次下的短命 hook 有三十秒冷却，避免反复重试，普通 PowerShell 不受其他宿主的失败影响。`setup` 交接协调器前做同样的探测。

### 房间与成员归属

**配对成员与会话轮换**

一台电脑可以同时有多组 1:1 配对。配对成员是经核验的窗口（原生进程身份；Codex 共用 daemon 下例外，按线程，见下文），带着它先后用过的会话 ID 列表。

- Claude `/clear`、窗口内 resume，Codex 和前台 `agy` 的 `/new`、窗口内切换或分叉，都只轮换当前会话，成员归属与房间不变，对方收到区分“上下文已清空”和“已切换对话”的提醒。房间成员同样：同一个已核验的原生窗口里仍是同一个成员、同一个房间，nxbridge 只轮换会话绑定。
- Codex 成员按“会话 ID + 配置目录”认人，不看打开方式：同一会话换用 daemon、`--no-daemon`、`nxbridge codex` 或后台托管打开，都是同一个成员、同一组配对（见“会话在窗口与后台之间转移”）。项目目录不一致时不自动接回，由用户选择。
- Claude 新进程 `--resume` 旧会话时，只在原窗口确认已退出且唯一匹配时接回原配对；否则不自动接回，也不自动新建或配对搭档，核验不了时由用户选择（选择方式同下面的续开）。关掉后重新打开同一会话的房间成员同理：只有相关的活动房间正好一个、旧进程确认已退出时才复用原成员；同一历史开在多个窗口里或身份未核验时，不自动视为同一成员。
- Claude Code 自己续开会话时会换新会话号：启动参数为 `--session-id <新会话> --fork-session --resume <原会话 ID 或记录路径>`，原会话记录里写入 `{"type":"continued-in","continuedInSessionId":"<新会话>"}`。两种证据有一种核对上即认定是续开（路径形式的 `--resume` 须指向已登记原会话配置目录 `projects/` 下的记录）；都没有时按新的根会话处理。Codex 以新 rollout 首条记录里的 `forked_from_id` 认定分叉，按同样规则处理（下面的换回命令只给 Claude 窗口）。
  - Claude 还在读取旧日志时，窗口先登记，后台继续分块读取。此时 `window_recovery.state` 为 `scanning`，可以照常发信。仅因日志太大读得久，不会要求用户选择。读取失败才按核验不了处理。
  - 扫描期间发出的消息会先保存。两秒内有结果就直接返回消息编号，否则先返回 `lineage_held` 和草稿编号 `selection_id`。确认是新会话后按第一次发信的规则组房间，多条草稿依次发送。确认是续开后只发到原来的配对或房间。协调器重启后继续处理，T3 Code 重开同一会话时要先确认旧进程已退出。`/clear` 或切换对话后不会把旧草稿带入新对话。
  - 收到草稿编号后不用重发。结束本轮前或迟迟没收到答复时，用 Claude 的 `ListAgents` 或 MCP 的 `status` 查看结果。发出后会列出对应的 `message_id`，稍后才发进房间的消息还会有房间通知。无法发出时会列出失败原因。消息编号代表协调器已经接收消息，对方是否已读要看投递状态。
  - 自动接回：原会话由用户打开，仍在配对或房间里（或有配对意外中断的记录），没有在退役、接管或恢复中；原会话和同源其他窗口登记过的进程都确认已退出；续开唯一，项目目录和配置目录一致；新窗口仍在，且没有配对历史。满足时新会话沿用原成员，房间、配对、待回答的问题和检查点照常接上，不向其他成员发“已切换对话”提醒；规则是否采用按新会话重新核对，不沿用原会话的结论。原会话没有配对或房间时只记下分叉关系。
  - 核验不了时两边都保留，不自动转移，也不自动新建或配对搭档。新窗口发出的消息先保存，接上原配对或房间后各发一次。改配别处则不转发。核验每 5 秒重试，原窗口晚些退出仍会自动接上。满 5 分钟后状态显示为需要选择（`window_recovery: needs_choice`，用户行）；原窗口确认仍在运行、与新窗口并存时不等 5 分钟，立即显示为需要选择，核验照常继续，用户还没选时原窗口退出仍自动接上。之后新发的消息不弹选择框（本仓库与官方不同）：消息不发出也不排队，结果给出计划状态和在独立终端运行的 `nxbridge room form --member <成员 ID> --plan <计划 ID>`，由用户在那里选现有的用户窗口、新建后台成员（`collaboration.implicit = never` 时没有这一项）或取消，从不预选，不列原会话的后台搭档；取消只结束这一次选择，之后发信仍按核验中处理。Codex 共用后台服务（daemon）里的分叉由官方会话快照判断，原会话确定仍在或有多个分叉时直接进入需要选择，不等 5 分钟。核验期间也可以用 `nxbridge pair --claude <成员 ID> --codex <成员 ID>` 明确指定任一已启用的成员（包括 nxbridge 启动的后台成员和原会话的搭档），提交前照常核对，任一方已有配对时加 `--replace`。原会话由 nxbridge 启动时同样等用户选择。
  - Claude 窗口接回前已配上原配对之后新建的 nxbridge 后台 Codex 时，不自动替换：状态、状态栏和 AI 说明给出 `nxbridge pair --claude <当前成员> --codex <原 Codex> --replace`（成员 ID 已填好），此时只接受这一条换回命令。换回后当前窗口和原来的 Codex 配成新的一对（旧配对记录归档），后来的 nxbridge 后台 Codex 解除配对并排队退役（随后异步停止进程，失败会重试；会话和消息记录保留，确认未送达的消息和待答问题取消）。协调器启动时也会检查已有的这类配对。
- 已有配对不会被新窗口或 fork 抢占，替换需 `pair --replace`。

**组房间**

还不在任何房间或配对里的用户主窗口（Claude、Codex 或交互式前台 `agy`；无界面 `agy -p` 除外）第一次发信时直接组房间，不弹表单、不等用户（本仓库与官方的有意差异，见 [development.md](development.md) 的“与官方 nxbridge 的有意差异”）。后台或发起窗口的插件不支持组房间时（例如尚未重新加载的旧版插件）仍走下面“旧的配对选择框”。

- 第一次发信不查看现有窗口和可接回的会话：名单里每个宿主都新建后台成员，模型和推理强度取宿主默认值（`partners.<宿主>.*`）。房间、启动预留和原消息（含 nxref 展开和图片）在同一事务里提交；任何一步失败（例如 nxref 找不到，`ref_missing`）整体回滚，错误由这次发信直接返回，不留下带草稿的计划。
- 某个启用的宿主暂时不能新建（指定的启动程序不存在、启动设置检查不通过，或之前的后台启动、回收还在核对，`formation_launch_pending`）时整次发信失败，写明宿主和原因，并给出 `nxbridge config set hosts.<宿主>.enabled false`（关掉它后重发）；没有其他已安装且启用的宿主时报 `formation_unavailable`；`collaboration.implicit = never` 时报 `partner_missing`，给出在独立终端运行的 `nxbridge room form --member <成员 ID>`。三种情况都不发出消息、不启动任何成员。
- 已有计划时，如果手动组队仍在等用户选择、表单租期还没结束、续开仍在核验或计划正在排队，新消息不发出也不排队。结果给出计划状态和终端命令 `nxbridge room form --member <成员 ID> --plan <计划 ID>`，不自动弹表单。旧版本留下的、未被领取的普通带草稿计划，在这次发信提交时作废、原草稿不发送，回执注明（`superseded_draft_id`）。
- 发信不弹旧的两方配对选择框；只有原搭档窗口关闭（`hosting`）或配对意外断开（`pair_lost`）时才在发信的 Claude 或 Codex 窗口里问用户怎么接上。
- 用户自己发起组房间（Claude `/nxbridge room`、Codex `nxbridge room`、用户要求时的 `choose_partner`、终端 `nxbridge room form|grow`）时，按下面的名单、候选和表单规则生成计划，用户在表单里选；这类计划不带草稿。

- 名单：发起窗口之外，每个已安装且启用（`hosts.<宿主>.enabled`，默认 true）的宿主一个槽位。已安装指找得到宿主程序：Claude、Codex 按后台启动设置解析，Gemini 设了 `hosts.agy.command` 就用它，否则设了 `hosts.agy.binary` 只用它（找不到时报 `agy_unavailable`），都没设才查 PATH，再查默认安装位置。显式指定的程序找不到时，这个宿主仍列入名单，提示具体的配置问题。没有按房间排除某个宿主的选项；不要某个宿主只能在配置里关闭它。
- 候选：同一项目目录里用户自己开着、已启用、支持房间的交互式窗口（Claude、Codex、前台 `agy`）；以及发起窗口以前所在房间里由 nxbridge 启动、同目录、已启用、当前不在任何房间或配对中、会话可恢复的后台成员（Gemini 还要求能证明原进程已关闭或已退出）。
- 有候选的槽位（加成员时还包括以前离开过此房间的宿主）在一个原生表单里由用户逐个选择，从不预选，唯一候选也要确认；没有候选的槽位自动新建后台成员；`collaboration.implicit = never` 时不自动新建，这类槽位也进表单，只有“新建后台 <宿主>”和“这次先不组房间”两项。全部槽位都自动新建时不弹表单，直接提交，回执列出新建了谁。尚未确认采用当前规则的用户窗口照常列为候选，注明“尚未确认收到协作规则”，选中后照常提交。
- **已打开但暂时不能选的窗口：** 同目录里已打开但尚未确认支持房间的 Claude 或 Codex 窗口不作为可选项列出，槽位题目下方会附带说明：使用 App Server 或共用后台服务的 Codex 窗口尚未确认在用新版插件时，提示在那个会话里让 Codex 调用一次 nxbridge 的 `status` 再打开选择框；其他尚未就绪的 Claude 或 Codex 窗口，提示插件可能还在加载、稍后重新打开选择框，一直看不到则关闭重开（Codex 会直接给出 `codex resume <会话 ID>` 命令）。
- 任一槽位既没有候选也不能新建时，计划带原因代码挂起：不提交、不发草稿，也不悄悄略过该宿主。某个宿主的在线会话清单核验不完整时，这个槽位不自动新建，进表单只列已核验的会话，另给明确的“新建后台 <宿主>”一项（`reason_code: inventory_unverified`）；核验不了能否恢复的已归档后台会话直接跳过，不挡组房间。旧版工具（例如 Codex 插件的 `send_message`）、`select_partner`、配对码、终端 `nxbridge pair`、接回（`--restore`、`adopt`）和 `room create|join` 走同一套准入检查（挂起的组房间计划、启动或退役中、续开核验），明确指定成员 ID 也不例外；已有的配对照常收发。旧的显式入口（发信除外）遇到候选核验不完整时同样不自动新建，而是打开选择框，只列已核验的窗口和确认可恢复的之前的后台搭档；新建前最后一次核对时候选又变得不完整，才按 `inventory_unverified` 不发草稿，AI 稍后重试同一调用，不要求用户重发；已排队的组房间计划保留原草稿。
- 提交前重新核对所选候选和自动新建槽位的范围，有变化就不提交（`formation_changed`），重新打开选择框核对。成员资格、启动预留和原草稿在同一事务里写入；新建和接回的成员随后由各自的生命周期启动，回执标注“启动中”。被选中的用户 Codex 窗口同时记为可主动叫醒（见“Codex 共用后台服务（daemon）”）。
- 新建或接回的成员没能启动时，原因写进成员行（`nxbridge status`、Claude `ListAgents`、Codex `nxbridge.status` 和 Gemini `status`；正在自动重试的按“给人看的状态”暂缓显示）。权限变严按更严的设置自动重试；发起窗口关闭了 nxbridge、成员或房间暂停时保留启动预约，恢复后继续；Codex 不接受后台运行设置时保留预约，用户修好后在独立终端运行 `nxbridge room resume --room <房间 ID>`，用同一个待启动成员和原任务重试，不另建；还没核验到会话时结果按不明处理，不建第二个，原任务保留；发起窗口已离房或失去用户窗口归属时不再启动，需要的话由用户重新加成员（新成员）。
- 计划 10 分钟有效。只有用户主窗口能发起（后台成员、无界面 `agy -p` 和子代理不能）。确认只认原生来源：Claude Mod 表单、Codex 的 MCP elicitation、交互式 `agy` 同一窗口和会话内的用户输入，或独立交互终端的 `nxbridge room form|grow --member <成员 ID> [--plan <计划 ID>]`；模型工具 `choose_partner` 只能打开表单，不能提交选择。
- 取消整个计划时，在 Claude 或 Codex 任一题里选最后一项“这次先不组房间”，或在终端输入 `q`。不会跳过某个宿主继续组队，也不发草稿。
- 关闭、超时、打不开、Codex 表单被拒绝、回答为空或无法解析都算未回答。保留计划和已有草稿至过期，释放这次领取。第一次未回答时 AI 只问一次是否重新打开同一计划。第二次未回答（重启后仍计数）直接给出独立终端命令 `nxbridge room form --member <成员 ID> --plan <计划 ID>`。在终端按 Ctrl+C 也会放回计划。模型不能根据对话文字替用户提交选择。
- 计划挂起期间再发信，按上面的“已有计划时”处理。
- 新建成员的模型、推理强度只来自用户的话（模型经 `choose_partner` 的 `profiles` 传入；终端用 `--model`、`--effort`、`--service-tier`）或宿主默认值（`partners.<宿主>.*`）；表单的“新建后台 <宿主>”一项写出确切值。

**已在房间里**

Claude 输入框 `/nxbridge room`（兼容 `/nxbridge pair`）、Codex 输入框直接输入 `nxbridge room`（兼容 `nxbridge pair`，后台支持组房间时让 Codex 调用 `choose_partner`）、模型工具 `choose_partner` 或终端 `nxbridge room grow` 显示当前成员；有已启用却不在房间里的宿主时，按同样规则生成加成员（`grow`）计划，没有候选且没离开过此房间的宿主直接新建加入。没有替换成员的表单；成员离开用终端 `nxbridge room leave`。带配对码的 `nxbridge pair <码>` 和独立终端里直接运行的 `nxbridge pair` 仍是旧的两方配对。离开过此房间的宿主不会自动加回，再加入一律由用户在表单里确认。新成员加入后，其他成员收到一条加入提醒。

**旧的配对选择框**

支持组房间时，第一次发信按上面的组房间处理；下面的“首次配对”只在插件或后台不支持组房间时出现。“换绑”“接回之前的后台搭档”描述的旧配对选择框，在处理已有的配对时仍可能出现。

**首次配对**

没有配对时，第一次发信若同目录已有未配对的对方窗口（含唯一一个），一律先让用户在原生选择框里选大类：现有窗口 / 新建后台搭档 / 暂不配对。

- 选择框不列具体窗口；唯一候选直接点名，多个候选时由 AI 在对话里和用户确认，再用 `select_partner` 提交用户的选择。
- 选定后自动发出原消息，不静默占用用户开的窗口。
- 没有候选时才直接按需启动原生后台搭档，每组托管配对按需使用自己的 App Server。有可接回的之前的后台搭档时也算有候选，先让用户选择（接回 / 新建 / 暂不配对），不静默新建。
- 也可在目标窗口输入一次性配对码 `nxbridge pair <码>`。

**换绑**

已配对时 `/nxbridge room`（或 `/nxbridge pair`）、模型工具 `choose_partner`（只打开选择框）或 Codex 输入框 `nxbridge room`（或 `nxbridge pair`）打开同一选择框换绑：现有窗口 / 之前的后台搭档 / 新建后台 / 解除配对 / 保持不变，替换原子完成。

- 没有原生提交证据的未送达消息标为作废（`cancelled_message_ids`，可由 AI 按需重发）。
- 可能已被看到的列为 `uncertain_message_ids`。
- 两者均不自动重放。

**接回之前的后台搭档**

换绑或解除配对后，被换下的 nxbridge 后台搭档不会丢：只要它的会话历史还在，就可以接回来，继续原来的会话和上下文。

- 候选：本窗口以前配过、由 nxbridge 启动的后台成员（主会话或 fork），已启用、当前没有配对，原配置目录里的会话历史核验可恢复。同一个成员只列一次。你自己开的窗口不在此列（关掉后不会被 nxbridge 代为启动）。续开接回后就是原来的成员，原会话配过的后台搭档照常列出；还在核验或等待选择的续开窗口不列之前的后台搭档，需要时用成员 ID 明确指定（见上文续开）。
- 选择框：只有一个时直接点名（如“之前的后台 Codex「名称」”，Codex 窗口里是 Claude）；多个时只给一类，由 AI 在对话里和你确认要哪个。选择框最多四项，现有窗口和之前的后台搭档都有、放不下时合并成一类“现有窗口或之前的后台 Codex（N 个）”。
- 提交前重新核验：成员仍空闲、会话历史仍在、没有被别的窗口或后台占用；随后按“后台成员自动恢复”的方式在后台接着原会话运行。核验不通过时当前配对不变，不新建会话，也不重放旧消息。
- 终端：`nxbridge pair` 在编号列表下另列“之前的后台搭档”，带成员 ID 和会话 ID（没有编号）；用 `nxbridge pair --claude <…> --codex <…>` 按编号、成员 ID 或会话 ID 指定，原来有搭档时加 `--replace`。`nxbridge pair --restore <原配对ID>` 也能直接接回一组已结束、双方都空闲的配对。
- 同一对成员来回换过多次时，按最近的一次配对接回；同一个会话配过不同的搭档时，用 `--pair` 指定。

### 协作提醒与异常检测

**房间里的协作提醒与回复义务（Claude、Codex、Gemini 通用）：**

- **回复义务**由明确要求回复的消息（`reply_expected`）产生，在发信提示和未读概要里列出。多人被点名时，默认任一人回复就满足。发信方也可以指定必须各自回复的成员。
- **欠回复提醒**发给等答复的成员。欠回复的一方结束一轮却仍未答复时，提示等待方核对是否已有未关联的答复、请对方带回复链接作答，或用 `resolves` 撤回请求。欠回复的一方是用户正在使用的窗口（`user_window=here`）时，不触发这条提醒。
  - 只有等待方在对方这一轮结束时空闲、其后一直空闲且允许主动唤醒，才可能为提醒单独唤醒。每个等待方每轮最多一次，多条欠回复合并计算。期间房间收到能补充次数的用户输入后，旧提醒不再单独唤醒。
  - 同一房间的所有成员共用 `collaboration.completion_wake_limit`，默认 4 次，设为 0 关闭这类额外唤醒。能确认未提交，或确认这一轮没调用工具、没发信、没派生任务时退回次数，结果不明照计。用完后仍可随下次工作附上有效提醒。正常发信、回复、故障通知和旁观消息各按自己的规则投递。
  - 同一房间当前用户窗口里的新输入才补满。Claude 认输入框、桌面端或 VS Code 的提交，Codex 认开始新一轮的用户输入（排队输入和 nxbridge 自己送入的内容除外），交互式前台 `agy` 认经会话记录核实的用户输入。T3 Code 等通过 Claude SDK 提交的输入即使启用 `hosts.claude.sdk_user_prompt` 也不补充。重连、重启和等待不补充。调低上限立即生效，调高要等下一次符合条件的输入。
- **旁观成员被动叫醒兜底：** 别人之间的对话不单独叫醒旁观成员；当旁观成员空闲（`ready`）且最早一条未读旁观消息满 `collaboration.passive_wake_minutes`（默认 30）或未读条数达到 `collaboration.passive_wake_messages`（默认 7）时叫醒一次，不启动离线后台成员。
- **未读概要：** Codex 和 Gemini 每次调用 nxbridge 工具时附最多 5 条未读房间消息概要（无变化时附简短计数）；Claude 发信结果如有未读点名消息也会附提示行，备用 MCP 带完整概要。
- **健康提醒频率限制：** 房间健康提醒对相同事实去重，对同一收件成员执行 1 分钟全局冷却，对同类提醒执行 10 分钟重复冷却（更高严重级别或恢复通知除外）。

**协作提醒（房间和旧式两方配对）**只在成员工作时附带，不唤醒、不代发、不开新轮次。

- 房间里只累计本方忙碌且至少一个其他成员空闲可用的时间。暂停的房间不计时。待回答的问题只影响参与问答的成员。发信重置计时和次数，收到点名消息并确认进入上下文只重置计时，旁观副本不算联系。
- 旧式两方配对要求本方忙碌、对方空闲，双方都没在切换上下文或暂停，没有待回答的问题、未送达或结果不明的消息。
- 阈值按检查时的实际 effort：B=`collaboration.sync_tip_minutes`（默认 30，0 关闭全部协作提醒），xhigh/max 为 B，high 5B/6，medium 2B/3，low/minimal 及未知或数值预算为 B/2；房间里的间隔和冷却时间都至少为 15 分钟，按同一间隔重复，每段最多 3 次。effort 变化只影响下次判定。未配对且未禁止隐式配对时，提示可以直接发信；用户主动解除过配对的成员按持久标记不再提示。
- 计时只累计实际观察到的 busy：两次观察间隔超过 120 秒的部分不计，协调器启动时暂停已持久化的计时；未配对的根会话也由现有 5 秒周期采样。`sync_tip_minutes` 为 0 时不累计。
- 长上下文：用最近一次请求的输入侧 token（含缓存，非累计），默认档位 400k / 600k / 850k（`collaboration.context_tip_tokens`），同一对话每档一次（换绑定代次或配对不清除已过档位，只清除待发和旧用量），一次跨多档只发最高档；确认的压缩只作废旧用量和待发档位，压缩后第一次新用量作为基线，基线及以下档位视为已过。**压缩不重置沉默计时、提醒次数和 `busy_unanswered` 升级锚点**（实际 Codex 会话约每 26–36 分钟自动压缩一次，重置会让沉默提醒永远不触发）。Claude 侧经 Mod 随节流的 tip-sync 上报 `$.session.usage()` 与确认的压缩；Codex 侧取原生 token 用量通知。
- 旧式两方配对中，同时到期的空闲或台账提醒与协作提醒合成一条，共享 B/2 冷却；`busy_unanswered` 的升级时间按第一次协作提醒计，重复提醒和长上下文提醒不推后它。
- 文本只陈述观察（对方空闲时长、未联系时长、长上下文、需要处理的消息编号）和可做的事，按 nxbridge 默认分工加用户额外要求重新分工，允许判断应独自完成。

**异常检测只陈述事实、不做语义判断：**

- **停下欠回复（仅旧式两方配对）：** 对方转为空闲超过 `collaboration.idle_notice_minutes`（默认 5，小于 5 按 5，0 关闭）分钟、且有它看过却没有关联回复（Codex 用 `in_reply_to`，Claude 由 Mod 按已核验来源自动关联）的显式待回复消息（`[reply]` / `reply_expected`）时，向委派方发一次第 3 档被动提醒：只在下一个安全边界附加、不唤醒，同一段空闲只提醒一次，不打扰空闲方。对方在该消息之后发出任何消息即视为不再待回复；汇报、知会和确认不产生回复义务。
- **忙碌未回复（仅旧式两方配对）：** 对方收到同步提醒后又过一个同步周期仍未回复委派消息时，即使工作有进展也提醒委派方（只附加、不唤醒）。
- 投递长时间停在某一状态、忙碌却无进展或只能等工具、进程或协调器掉线、Mod 未登记或版本过旧、Codex hooks 执行失败或长时间没有事件，都会作为一次性事实通知送达相关方，并出现在 `status` / `doctor` 和 Claude 状态栏。
- 成员这一轮在原生重试用完后失败并停下（Claude、Codex 和 Gemini 都适用）：再等 30 秒（排队的消息或新一轮可能马上接上），然后叫醒其他成员一次（房间里为其他所有成员，两方配对为另一方），写明原因（有模型服务返回码时一并写出），由它决定发一条简短的继续消息、自己接手，还是告诉用户。不要求委派方事先标了要回复；同一轮只叫一次，新的失败轮次重新提醒，同类提醒每 10 分钟最多一次；限流、额度和登录这类通常会持续的原因，会提示先看状态、不要反复重发。nxbridge 不会自动替任何一方继续。
- 唤醒 Codex 的次数用完（消息仍在它的持久收件箱），或消息已进入原生历史、但模型续跑 3 次都失败：对方空闲时叫醒发信方（房间里为其他所有成员）一次。nxbridge 在后台启动的成员，由发信方判断要不要发一条简短的继续消息再试；用户自己开的窗口，AI 会告诉用户在原窗口继续的具体一步（取件时还要调用 `nxbridge.receive_messages`，升级前旧会话为 `claude.receive_messages`），不重启、不重发。还在重试或最后一次结果不明时只显示在状态里。
- 子代理完成时主线程已空闲（Codex）：Codex 原生在主线程空闲时只把子代理完成通知记入历史，不开新回合（V2 `trigger_turn=false`，V1 只注入不开回合）。nxbridge 记录本会话直属子代理的终止身份（`agent_id` 与子代理 turn ID）；完成时主线程已空闲，或主线程 Stop 时在原生历史里找不到主线程确切读入这条子代理结果的记录（只有后续模型输出不算），就归入一批持久的待处理完成，主线程空闲时叫醒一次。下一次 `UserPromptSubmit` 附上事实：读取原生历史里的子代理结果后继续（`SubagentStop` 略早于原生结果入队，结果通知还在到达时就在本回合内等待），不重跑已完成的子代理，仍在运行的子代理在本回合内等待或推进。能证明已读的不唤醒；证据不明的保留待处理，宁可多一次有界续跑，也不永久停住。
  - 主线程这一轮还开着时，nxbridge 也从主线程自己的原生历史核对（不依赖和主线程的连接，连接正在重建时也能核对）。这一轮还开着、最近 15 分钟内观察到进展时，按正在处理看待：不唤醒、不报异常，`status` 里只写明在核对：“Codex 的子代理已做完，正在核对主线程有没有接着处理（主线程这一轮还在进行，最近有进展），不用操作”。判断主线程接着处理了，只认历史里先有这个子代理那一条确切的结果、之后主线程这一轮又有它自己的工具或 MCP 调用，这样的结果在这一轮里不算待唤醒。协调器启动后的 60 秒内还没核对出结果、主线程又暂时连不上、在等重新接上或正忙时，同样只在 `status` 里写明，括号里是“nxbridge 刚重启，正在从会话记录核对主线程的进展”。这些都只是暂缓，不算已读：这一轮结束，或者 15 分钟没有观察到新进展，仍没能证明已读的，回到上面的待处理，按原来的条件叫醒一次。只有从没为这些结果提交过唤醒时才叫醒；提交过的（包括送达结果不明的）不重发，没法确认已处理时按下面的被动异常报告。
  - 只适用于已登记、已配对的根会话和分叉会话，沿用现有唤醒授权和闸门，不新建配对或宿主。中断暂停、暂停、禁用、上下文切换、授权和原生人工审批闸门在提交前和消费时都生效。
  - 与进行中的成员消息或健康唤醒合并成一轮；主线程自然恢复或上下文变化时撤销待发唤醒。合并占用在提交进行中由当前协调器持有，提交返回后（或协调器重启后遗留的记录）30 秒过期：之后成员消息照常唤醒，已提醒过的完成不再重复自动提交。
  - 传输先用现有原生唤醒（`--no-daemon` 窗口的原路径是原生排队接口 `thread/queue/add`，与 `codex queue` 命令同一接口）。原生唤醒在写入前确认不可用或被明确拒绝，并且仍能通过现有连接只读核验会话已加载且空闲时，改用一次原生排队：经已核验端点的现有原生控制连接调用 `thread/queue/add`，带持久化的不透明 `clientUserMessageId`，不新建或恢复会话（不用 `thread/start` / `thread/resume`）。连接不上、核验不了或提交结果不明时不排队、不重试。排队成功只表示已入队，不代表已读或已唤醒。
  - 唤醒提醒要求 Codex 结束本回合前，先把结果告诉在等待的其他成员，或继续已授权的任务。这只覆盖唤醒回合；后台 Codex 的普通回合未告知就结束，由“后台做完一轮”兜底。
  - 待处理批次叫不醒或没法确认已处理时，作为被动异常 `subagent_completion_held` 每批报告一次：无可用通道、被闸门挡住、提交结果不明或被拒、唤醒次数用完，主线程这一轮 15 分钟以上没有观察到新进展，或者这一轮已经结束、过了 30 秒主线程仍显示忙。进入 `integrationIssues`（带 `owner`，用户窗口另带名称和会话 ID）和 `status` 里成员的 `childCompletions`（`unconfirmed` 表示没法确认已处理，不代表没处理），并附加给配对的 Claude，不唤醒。主线程自然恢复或通道恢复后撤销。上面只在 `status` 里写明在核对的情况不算异常：不进 `integrationIssues`、不附加给 Claude，Claude 状态栏也不提示；`childCompletions.hold` 里带 `observing: true` 和核对原因。
- 后台做完一轮（`completion_guard`，仅适用于未转成房间的旧式两方配对）：nxbridge 在后台根据原生状态判断，只在像是停住时给模型一句话，不转发最终回复原文，不靠模型自己标记，也不靠计时。
  - 范围：后台指 nxbridge 启动的后台成员（含托管的 worker 子会话），前台指与它配对的用户窗口；两个方向都适用（后台 Codex 配 Claude 窗口，或后台 Claude 配 Codex 窗口）。两边都是后台、或两边都是用户窗口时不适用（`not_applicable`）。前台做完一轮不告知后台。原生子代理照旧走父会话的完成通知。
  - 做完的判定：Codex 是原生 `task_complete`（不含出错、中断、等审批）；Claude 是这一轮成功结束，并且 Stop 时后台任务和定时任务都是 0。中途还要继续的 Stop 不算做完。
  - 第一层，后台结束时拦一次：这一轮由搭档消息开始、整轮没用任何非 nxbridge 工具、此刻前台空闲时，拦下这次结束并附一句提示（`background_zero`）：有自己负责的工作就现在做，需要搭档做事就发要回复的消息写明下一步，否则不发消息直接结束；最后一次发信之后又做了工作、还没汇报时，提示结束前先汇报（`background_unreported`）。只看工具和发信这些事实，不看消息字面，说了“这就开始”也照样会被拦。每轮最多拦一次，同一回合继续，不开新轮；被拦下的结束不算做完，不标就绪，也不当作安全重启或迁移的空闲证明。工具和发信的记录不完整时直接放行，交给第二层。
  - 第二层，告知前台：后台停下时这一轮没调用干活的工具、做了事没汇报或无法确认，并且前台还没看到这个状态时（不论第一层是否拦过），前台正在忙就在它自己结束时拦一次附一句话，前台空闲就叫醒一次（`foreground_completed`，`source=background_completed`）。话里有后台名称、结束时间、这一轮的情况和剩余次数，提示前台：后台负责的工作没做完就发要回复的消息写明下一步，已做完或需要用户就不发消息直接结束。其他做完的情况只更新状态，不进模型上下文。后台又开始工作时撤销还没送出的提示。提醒确定没送进前台时（例如送到时前台正忙被丢弃），保留同一次额度和同一件事，等前台下次从忙变闲再送；前台一直空闲时最多再试一次，之后只在状态里显示（`notice_retry_held`），不反复提示。
  - 次数：上面三种 nxbridge 自己的出手共用 `collaboration.completion_wake_limit`（默认 4，设为 0 关闭出手，状态照常显示）。出手之后那一段什么都没做（没调用任何工具、没发信、没派生任何东西）就退回这一次；证据不明的照样计入。只有用户输入才补满：Claude 窗口只认本人在输入框或 Claude 桌面端、VS Code 里的提交（`hosts.claude.sdk_user_prompt` 打开的 SDK 输入不算）；Codex 窗口分不出手打和脚本送入，开始新一轮的输入里，除了 nxbridge 自己送入的内容都算；Codex 正忙时排进队列的输入（`queue`）一律不算，因为任何程序都能这样排进去。上限在用户输入时记下，之后改配置或重启都不会补；调低（包括设为 0）立即生效，按记下的和当前配置里较小的算，调高要等下一次用户输入。搭档消息、汇报、工具调用、文件改动、定时任务、重连和时间流逝都不会补。用完后不再出手：前台是 Claude 窗口时，它的状态栏显示后台停下了、提醒已用完；前台是 Codex 窗口时只在 `status` / `doctor` 里显示。在前台窗口提交符合上述条件的新输入即恢复。
  - 保证的范围：每次用户输入之后，nxbridge 有实际效果的出手最多为上限次数，不会自己引出无限循环。正常的搭档消息照常投递和唤醒，不受这个次数限制；两个模型自己来回发消息不在这个保证里。
  - 暂缓：前台忙（`foreground_busy`）、后台又开始工作（`background_busy`）、有待用户回答的问题或待批准的操作（`pending_user`）、暂停（`paused`）、关闭（`disabled`）、连接中断（`runtime_unavailable`）、后台实际状态还没确认（`native_state_unverified`）、次数用完（`wake_budget_exhausted`）、没有前台窗口（`no_foreground`）、刚提醒过（`notice_cooldown`）、提醒没送进前台、等前台下次忙完再送（`notice_retry_held`）、正在确认前台是否收到了结束时的提醒、等前台这一轮收尾（`foreground_tip_pending`）、次数记录是读不懂的版本写的（`budget_unavailable`：不出手，做完的状态照常显示）。次数用完显示在 Claude 前台窗口的状态栏；其他暂缓，以及 Codex 前台窗口的次数用完，只在 `status` / `doctor` 里显示。
  - 状态：`status` / `doctor` 里配对和成员的 `completion_guard`（`background_id`、`foreground_id`、`state`：`not_applicable` / `running` / `completed` / `pending` / `limited` / `unavailable`，`turn_id`、`completed_at`、`reason`：`no_tools` / `work_after_message` / `unverified` / `reported`，`hold`，`budget`：`used` / `limit` / `remaining` / `awaitingProof`）。

### 卡住的 Codex 轮次（`recover`）

Codex 一轮工作长时间未见进展时，`status`、`/nxbridge` 和 Claude 状态栏会提示具体情况：模型服务挡住了请求（返回码或超时、连不上，以及最近一次时间）、网络重连中（第几次）、正在等工具执行完成、这一轮失败，或者原因未知。nxbridge 不会因为时间到了就自动中断。这一轮失败时，状态栏会写出模型服务给的原因（原生重试用完时注明“已重试到上限”），并按上面的规则叫醒 Claude 一次。服务直接拒绝请求本身时（例如“当前模型要求更新版本的 Codex”），通常会重复出现：状态栏写明持续出现就需要升级 Codex 或换用其他模型；被叫醒的 AI 会把确切错误转告你，最多再试一次，不会反复重发。以失败结束的这一轮可能一个 hook 都没跑到，不会因此报“hooks 没有生效”。

判断是不是在等工具时，不只看原生事件（App Server 的事件和最新几条记录，或 Codex 窗口的 hook）：有些内置工具（例如用来等待的 `sleep`）执行完之前，原生事件里不一定看得到。所以快要判定未见进展时，nxbridge 会先读这个会话 rollout 的开头（核对是同一会话）和末尾最多 1 MiB，找出本轮已经发起、还没有结果的工具调用，有就按“正在等工具执行完成”处理。只按调用和结果是否配对判断，不针对具体工具；只保留调用编号和时间，不保存参数和输出；这些调用只说明在等工具，不算新的进展。rollout 读不到或读不全、也没有别的正在执行的证据时，只显示“进度暂时无法观测”，不判定没有进展，也不发停滞提醒；确认没有在等的调用时，才提示“已 N 分钟未见进展，原因未知”。

模型服务挡住请求时（`health.modelRequest.blocking === true`），原因只有用户能处理或只能等待：只陈述原因，不给恢复命令、不唤醒模型、不追加继续指令，也不再派生 hook、投递或联系频率类提醒。原生的内部 HTTP 重试不发 App Server 通知，所以证据来自 Codex 诊断库中本会话、本轮、本进程的 HTTP 客户端记录，只读取状态码、类别和时间，不读取地址、请求头或正文；诊断库缺失、改版或锁定时视为无证据，仍显示“原因未知”。

确认确实卡住后：

1. 先用 `recover codex --dry-run` 查看目标。
2. 再用 `recover codex --turn <turn ID>` 中断这一轮，并让 Codex 检查已有进度后继续。

这一轮已经失败停下（原生重试用完，例如限流、模型服务拒绝请求），而你仍要后台 Codex 接着做时，用同样两步：`--dry-run` 会给出失败那一轮的命令，执行后不需要中断，直接在原会话发出一次由你发起的“检查已有进度后继续”指令。同一轮只接受一次，再执行会提示已经请求过、不再发指令；模型服务本身的问题（限流、额度、版本要求）不会因此修好，再失败时按上面的规则提醒。

约束：

- 执行前会再次核对：卡住的轮次在最近 30 秒内有进展、或者已经正常结束，都会拒绝执行；失败停下的轮次只接受最近一轮，之后有了新的一轮、新进展，或者 Codex 正在等问题、审批或重启时也会拒绝。
- 命令只表示指令已经提交；Codex 是否真的开始了新的一轮，用 `nxbridge status` 确认。
- 文件、后台命令和消息记录都会保留。
- 恢复命令要在 Codex 之外的终端执行。

**会话本身卡住（`--recycle`）：** 上面处理的是卡住的一轮。nxbridge 自己的专用后台 Codex 如果整个会话用不了（进程还在、消息进不去，或断开后接不回原会话），`--turn` 帮不上，按“后台成员自动恢复”里的“卡住的后台 Codex”处理。需要用户决定时，`status` 和 Claude 状态栏会给出完整的 `recover codex --recycle` 命令；事件 ID 和证据版本也可以先用 `recover codex --recycle --dry-run` 查看。`--recycle` 和 `--turn` 只能选一种；`--recycle` 要在 Claude、Codex 之外的独立终端执行。

**模型服务重试（`networkRetrying`）**

- 原生报告这一轮在等模型服务重试（如 5xx）时记为 `networkRetrying`：不自动中断或重启，状态和提醒不再建议 `recover --turn`。
- 此时 AI 发起的恢复一律拒绝，只有用户在 Claude / Codex 之外的交互终端（没有 Claude / Codex 祖先进程、有 TTY）明确执行才会中断。
- 重试用完、这一轮失败并停下 30 秒后，叫醒其他成员一次（房间里为其他所有成员，两方配对为另一方），由它决定是否让对方继续，不重放；Claude、Codex 和 Gemini 都适用。之后同一运行时重新有模型输出时，只在查询状态时可见，不再另行通知。

### 冷重启 Codex（`restart codex`）

`restart codex` 用原 ID 冷重启 nxbridge 自有的 Codex 会话，让它加载新版的提示、工具和技能，历史、model/effort 以及原有审批和沙箱设置都保留（改了 `config.toml` 里的审批或沙箱，要新开会话才生效）。

冷重启会重新读取 `config.toml` 里的模型服务配置（地址和认证）。如果会话启动后这部分配置改过，即使 `modelProvider` 名称没变，请求也可能发往另一个服务。会话历史里的加密推理记录只有原来的服务认可，换了服务会被拒绝，报 `invalid_encrypted_content`，而且之后每一轮都会重复。遇到这种情况，先把模型服务配置改回会话原来用的那个服务，再重启或恢复会话；配置改回之前反复续跑没有用。

- 会话正忙、有已经尝试投递但结果未确认的消息（发送中、交给宿主排队、被扣留，或续跑、唤醒尚未确认），或与其他线程共享 App Server 时拒绝执行。
- 后台 Codex 需要刷新插件时，nxbridge 还会核对之前的唤醒。仅凭成员空闲不能确认上一轮已结束。已离开房间的旧成员记录在恢复时清理。仍在房间的成员按原生会话历史核对轮次，换过进程的还会核对旧进程是否已退出、对应投递是否已结清。
- 刷新因未确认的消息或唤醒而停下、且允许用户决定时，状态会列出具体项目，并给出 `nxbridge restart codex --member <成员 ID> --accept-unconfirmed <确认码>`。只有用户接受这些工作可能尚未处理完，才在独立终端执行该命令。确认码只对当时列出的风险有效。仍按原会话重启，不重发消息。
- 只剩“结果不明”的旧消息时，同一次重启请求里分段读完这个会话的完整本地历史（每段有上限，段间重新核对条件）：历史里找到的按“已进入对方上下文”结算；完整历史里都没有、且核对期间这条消息没变过的，不再挡重启，但状态保持“结果不明”，也不会重发。历史缺失、格式不支持或读不完时照旧拒绝，不停止原会话。从未尝试投递的排队消息不阻止重启，重启后照常送达；上一轮因模型服务失败停下（原生状态为 `systemError`）也算空闲。
- 要在 Codex 之外的终端执行，完成前不要关闭这个终端。
- 用户自己开的窗口只给出原生重启步骤。
- 状态栏提示“已信任新版 hooks 但会话还在用旧版”或“Codex 还没加载新版规则……”时，按这个会话是谁开的（`integrationIssues` 里的 `owner`）只给出对应的一种做法：nxbridge 后台开的，hooks 的情况写明 nxbridge 会在它空闲时自动按原会话重启，规则的情况写明“由 Claude 择机自动重启”；用户自己开的窗口，请用户空闲时退出再按原会话 ID 恢复。判断不出是谁开的时才两种都写。
- Codex 插件内容一变（更新改了插件里的任何文件），Codex 会要求重新信任 nxbridge 的 hooks；在那之前已经在运行的 Codex 会话，即使信任了也还用旧的信任状态，hook 会一直报“plugin contents changed; hook approval required”，要重启或恢复一次才好。所以：
  - 安装时如果 Codex 插件或 nxbridge 的程序入口变了，记下当时已在运行的 nxbridge 后台 Codex。等对应配置目录里 hooks 已信任，nxbridge 就在它们空闲时逐个按原会话自动重启（同一台机器一次一个，确认完成再下一个；被打断暂停的保持暂停）。之后新启动的后台不受影响。只有这种为刷新 hooks 的重启要求先信任；迁移连接文件、修复丢失的 socket 等其他重启不看 hooks 的信任状态，各自按自己的停机前核对进行。
  - 自动重启前要确认这个后台没有别的进程在跑（按启动关系核实过的 MCP 服务和它的系统控制台不算，和 Codex 程序同目录、按启动关系核实过的 Codex 自带常驻助手（`codex-code-mode-host`）也不算；Linux、macOS 上 MCP 服务另开、脱离了它进程组的后代仍算，Windows 上分不出是否脱离，同在这个后台作业里的后代都随 MCP 服务一起算作服务本身；macOS 上 MCP 服务的启动参数含空格、引号或空参数时没法确切核对，按挡住处理）。有进程挡着时，状态里写出进程号和程序名，它退出后自动重试；一直不退出（比如没法核实的 MCP 服务）就等后台空闲后手动执行状态里给的 `nxbridge restart codex --member <成员ID>`（这个进程可能会被一并结束）。
  - 重启没能确认完成时暂停给它投递、消息保留，叫醒搭档 Claude 一次，状态里给出手动命令；核实到这个会话已由新进程接上，或者确认这次重启根本没开始，就自动恢复投递。
  - Windows 上独立后台还没启动（没运行过 `nxbridge bootstrap`）时，自动和手动重启都做不了，状态里提示先运行一次 `nxbridge bootstrap`。
  - 新版已经装好、但后台服务还是旧版本（还没接班）时，自动重启先等着，状态里提示在 Codex 之外的普通终端运行一次 `nxbridge update` 让新版接手，之后照常在空闲时自动重启。
  - 已信任、只是后台还在忙（包括它开的子代理）或暂时没连上时，状态里只写“空闲后自动重启”，不再提信任；连续接活的后台要等它真正停下来。
  - 重启前先只读核对整个后台：根会话和它开的所有子代理都没有排队的输入、没有进行中的一轮，也没有 Codex 记录为还没结束的后台终端任务；核对时不改动 Codex 的会话和设置，也不暂停投递。被后台终端任务挡住时，`status` 和 Claude 状态栏写明是根会话还是哪个子代理的哪个任务、nxbridge 已经等了多久。Codex 不提供这个任务的进程是否真的还在运行，nxbridge 只说 Codex 的记录，不会去结束它，也不给手动重启命令（手动重启同样会被挡住）。同一个任务一直挡着时隔一段时间才再查，会话的轮次或状态有变化时马上重查。核对通过、准备重启时才暂停投递（之后再核对一次、保存重启信息、停止旧进程），真正提交停止后才显示“正在重启”。
  - 停止旧进程之前，先用 Codex 自己的启动检查确认这个会话记录的模型供应商和配置都能加载；加载不了就不停它，`status` 里写明原因，配置改好后自动再试。
  - 重启后旧的 MCP 服务进程没能确认退出时（nxbridge 只结束核实过的进程组），只在 `status` 和 Claude 状态栏里写出进程号，不叫醒其他成员，由用户决定要不要结束；确认退出后提示自动消失。
  - 刷新记录读不了时：标记文件坏了只停用自动重启，投递不受影响；重启记录坏了先把原内容原样另存在 nxbridge 的数据库里，再只暂停有证据受影响的后台的投递，各自给出手动命令；记录用户旧窗口（见下）的文件有问题时（部分读不了、单条记录读不了被另存隔离、长时间被占用），只影响旧窗口清单是否完整，读得了的照常列出，后台自动重启和投递照常；被隔离的记录另存为单独文件，用户确认不需要后删掉，提示随之消失。记录文件都原样保留。
  - 某个配置目录里 hooks 还没信任时，`status`、doctor 和 Claude 状态栏直接提示去 `/hooks` 信任，不用等真的报错；同时列出这个配置目录下用户自己开着的 Codex 窗口和各自的恢复命令，信任后逐个退出再恢复。用户自己的窗口 nxbridge 不会自动重启。
  - 信任以后，插件更新或信任之前就开着的用户自己的 Codex 窗口仍会一直报“plugin contents changed; hook approval required”，在窗口里再信任一次也没用。`status`、doctor 和 Claude 状态栏会一直列出这些窗口（按配置目录归在一起，包括没配对或离线的）和各自的恢复办法，直到对应的进程退出：独立窗口空闲后退出再恢复原会话；在 Codex 共用后台里运行的窗口，只改了插件内容时等后台卸载这个会话再恢复，插件的 hook 声明变了或判断不出时，要等后台本身重启后再恢复；这类窗口按后台进程记录，即使恢复后已不再报错，提示也会保留到那个后台进程结束。只是按时间推断、没有确切证据的写“可能”。这条只进状态，不叫醒模型。

### 按成员关闭（on/off）

用户可以关闭任一侧的 nxbridge。关闭的成员 `enabled=false`，持久保存在账本，并投影到私有目录的 `member-control.json`，供 hooks、MCP 和 Claude Mod 在不启动协调器的情况下只读判断。

关闭期间：

- 协调器对该成员不投递、不唤醒、不开轮次、不注入、不重启或迁移身份、不发运行时提醒、不报健康异常，也不隐式创建、恢复或替换它；窗口关闭后同样不会拉起。关闭后台运行的 Gemini 后，nxbridge 会结束它的后台进程；用户自己打开的前台 `agy` 窗口则保留运行，仅停用 nxbridge 通信。
- 房间里发给已关闭成员的消息先保留，重新开启后继续投递。旧式两方配对会拒绝新发送（`member_disabled`），关闭前已接收的消息保留。
- 该侧的 hooks、MCP 工具和 Claude Mod 除开关与状态外一律不做事，Mod 也不再注入系统提示段落或拦截发信。

开关来源：

- 模型工具 `set_enabled` 只能关闭（target 为 `self` 或目标成员 `target_member_id`，需 `user_requested`）。
- 开启只接受人工来源：Claude 根窗口输入框的 `/nxbridge on [claude|codex|agy]`、Codex 输入框直接提交的 `nxbridge on [self|claude|codex|agy]`，或独立交互终端的 `nxbridge on <claude|codex|agy> [--member|--session|--pair]`（窗口内与命令行里 `agy` 均也可写 `gemini`）。
- 终端的 `nxbridge off` 不要求交互终端：脚本和重定向输入也可以，只要命令不是在 Claude、Codex 或 Gemini 进程里启动的。

**按宿主关闭**

`hosts.<宿主>.enabled = false`（宿主为 `claude`、`codex`、`agy`，默认 true，敏感设置）关闭整类宿主：组房间和加成员不再列出、也不新建这个宿主；已有的这类成员按关闭处理（不投递、不唤醒、不启动或恢复），这类窗口里的 nxbridge 工具返回 `host_disabled`，提示把该键改回 true。`hosts.agy.rooms` 与 `hosts.agy.enabled` 作用相同（同为敏感设置），两者都设置时以 `hosts.agy.enabled` 为准。关闭的 Gemini 在状态里显示“已在设置里关闭（hosts.agy.enabled=false），不会被唤醒”。

### 成员问答

**Codex 和 Gemini 提问**

- 处理其他成员交来的任务时，Codex 使用 `nxbridge.ask`、Gemini 使用 `ask`，不要误用无人查看的原生提问（默认 `audience: "peer"` 问对应成员；省略 `to` 时问可核验的任务发起成员或房间内唯一其他成员，否则必须写 `to`；只有用户能决定时传 `audience: "user"`，由协调器按已核验的来源路由，忽略 `to`）。
- 它立即返回 `request_id/pending`，答案随后以关联消息送达，保留原生 `answers` 结构并单列来源和理由（理由可选）。
- 默认等待十分钟，到期明确报告未答复。
- 用户直接交来的任务，需要用户决定时 Codex 仍用原生提问。

**Claude 提问**

- Claude 照常使用 `AskUserQuestion`。
- Mod 只将可核验为其他成员（Codex 或 Gemini）发起的当前 turn 的问题交给对应发起成员，等待其 `answer_question` 回答后返回原生结构及来源说明；`needs_user`、超时或取消回原生表单。
- 用户与未知来源的 turn 保留原生。
- 没有选项的自由文本题可问其他成员，无法无损映射到 Claude 原生表单时明确交回提问方收集用户意见，不虚构选项。

**回答与升级**

- 收到其他成员的问题后，均使用 `answer_question` 作答（Codex 为 `nxbridge.answer_question`，Claude 和 Gemini 为 `answer_question`），需用户决定时提交 `needs_user`。
- Claude 另注册 `ask_user`，把只有用户能做的决定交给用户：本轮是用户在本窗口输入的就直接弹出原生表单，否则转给用户正在对话的成员，答案以消息送回。
- 转给用户的问题超时后，等核实用户回到原窗口，原提问成员会收到一次提示：仍需要就用 `replaces_request_id` 带上更新后的题目再问一次（每个问题最多一次），不需要就用 `withdraw` 撤回。重问的表单注明原来的提问时间；原问题若已收到迟到的回答，以回答为准、不再重问；只在回合之间弹出，不打断正在进行的回合。再次超时后只在状态里留一行提示。

**共同规则**

- 挂起问题先回答或升级，不反向提问：只拦下向正在问自己的那个成员反问；其他问题可以并存，几个问题也可以同时等用户回答。
- 带选项的问题默认只能从选项里选，提问方设 `isOther: true` 才允许另填文字；没有选项时就是自由文本题。选项说明（`description`）可以省略，选项的 `preview` 在 MCP 表单里按纯文本显示。
- 回答时理由（`rationale`）可选；`needs_user` 升级给用户时可以不带答案，或带空的 `answers`。面向用户的提问（`audience: user`）忽略 `to`。
- 窗口内的用户表单只在用户本人输入过的那一轮里打开，一直开到问题到期（`questions.timeout_ms`，默认十分钟）；成员（例如 Gemini）转到用户窗口的原生请求表单，每次领用的租约取 5 分钟和请求剩余期限中较短的一个，表单消失又没释放时，租约到期后可以重新打开。Mod 版本比当前旧、但有本人输入凭据的 Claude 窗口照样可以用问题表单。
- `status`、`watch` 和 `watch --once` 展示问题、选项、截止时间和结果。
- 配对暂停、会话结束或协调器重启会封存未完成问题，旧答案不会自动重放。更新时的协调器交接不算重启：未完成的问题原样保留，正在等答案的一方重连后继续等同一个问题，期限不变（见“更新”）。重连有时限，但这个时限只管重新连上：交接时断开得久一些，连上后仍照常等到问题原来的期限。
- Codex 不拦截原生 ask 或审批，也不修改 MCP 工具超时。

## 消息投递与提醒

### 送达失败时发信方自动知道

**消息送不到时，发信的模型会自动知道。** 模型不需要自己去查状态或问对方：

- 发信结果按实际情况写明：已提交、正在启动成员、投递受阻、可达性未确认、暂停、宿主暂扣或拒收、结果不明。只保存、还没提交的，不会说成“已提交”。
- 后台服务每 5 秒检查一次对方的进程、收件箱和连接。送不到时给发信的模型发一条系统提醒，恢复时再发一条，同一事件只提醒这两次。提醒标明“不是成员回复”，不会被当成任务。
- 后台服务异常退出后重启时，会检查没送出的消息：确定没提交过的继续投递，中途被打断、结果不明的标为“不确定”，**不会自动重发**。
- 后台服务和桥接进程都死掉时（旧式两方配对的断线兜底），Claude 端由 Mod 每 15 秒不经协调器独立检查。协调器连续 120 秒不可达（已卸载或启动预约进行中时不计；Claude 端两次观察间隔超过 60 秒则重新计时，Codex hook 观察稀疏时跨间隔累计；启动预约读不出时照常给出诊断任务，启动仍由 `bootstrap` 核验）即为一次断线（`broker_outage`，按 `epoch` 计；协调器稳定可达 120 秒后才结束这次断线，降级不影响结束：降级另有提醒，5 分钟无活动的降级记录自动过期），同一 nxbridge 目录下所有窗口通过 `run/broker-outage.db` 的短事务比较交换只认领一次，只有用户自己的窗口（`owner=user`）有资格认领，nxbridge 自己的无界面后台会话不会被叫醒：认领的那个窗口收到 `wake:true` 的唤醒，任务是先运行一次 `nxbridge doctor`（只诊断，不启动协调器）；确认协调器离线就运行一次 `nxbridge bootstrap`（先核验再启动，失败代价低）；仍不可达或反复崩溃时读 `run/broker.log` 末尾，把原因和用户要做的一步报告给用户，不改数据库、不结束进程、不循环重试；其他窗口只附加、不唤醒。认领后 60 秒内未入队即视为放弃，换别的窗口；已入队但确认没写入正文（写入前出错、插件重载或切换对话丢失租约、消费时任务已撤回）、入队后超时或认领者退出时释放给别的窗口，排除名单有时限；正文已交给 AI 或结果不明的从不重放。上一次唤醒后 1 小时内同一 nxbridge 目录不再唤醒，只附加说明，避免协调器反复崩溃时循环叫醒。断线记录库损坏时保留原文件、不再自动唤醒，普通提醒照常。协调器恢复后，每个窗口只附加一条恢复说明，不唤醒。Codex 端在下一次受信任的 hook 事件里收到同一断线的任务，与 Claude 端共用同一个认领；Codex 完全空闲、没有任何事件时，要等它下次有动作才会知道。
- 后台启动失败时，发信结果、`status`/`doctor` 和一次运行时提醒给出具体原因和重试命令，已接受的消息保留。

### 消息连接文件丢失与迁移

Unix 上，Claude 用一个 socket 文件接收别的会话发来的消息，nxbridge 收回执用的 socket 也放在同一个目录（Claude 只接受同一目录或它默认目录里的回信地址）。没有指定时，Claude 把它放在 `XDG_RUNTIME_DIR`、`CLAUDE_CODE_TMPDIR` 或 `/tmp` 下的 `cc-socks` 目录。macOS 默认没有 `XDG_RUNTIME_DIR`，于是落在 `/tmp`。Codex 的 socket 固定放在 `/tmp/codex-daemon-<uid>/`：`--listen` 指定的路径只是指向它的链接，所有支持的版本都这样，也没有环境变量能改。

有用户在 macOS 上遇到过：磁盘快满时，系统清理删掉了 `/tmp` 里放了约 3 天的文件，其中就有 Claude 的这个 socket。Claude 进程还在，socket 路径却没了，外面再也连不进来。具体是哪个系统程序、按什么条件清理，还没有查清。Windows 用命名管道，不受影响。

**放在哪里**

- **nxbridge 新启动的后台 Claude 不放在临时目录。** 新建后台（包括第一次从 `-p` 转为后台）时用 `--messaging-socket-path` 把 socket 放进 nxbridge 自己的持久目录 `~/.nxbridge/run`；路径太长时改用主目录下一个固定的短目录，不退回临时目录。只改这次启动的参数，不改环境变量和全局设置。
- 之后按原会话恢复已有的后台 Claude（`--resume <会话 ID> --bg`）时不带这个参数：实测恢复时带上它，Claude 会分叉出一个新会话。所以恢复后收件 socket 的位置可能回到 Claude 默认的临时目录，会话和后台任务本身不变。
- 这个参数不是所有 Claude 都认识（实测 2.1.145 不认识，2.1.308、2.1.316、2.1.328 认识）。启动前用所选的 Claude 实际试一下，不按版本号推断；不认识时仍按 Claude 的默认位置启动。
- 长期运行的后台控制 socket（托管子进程、后台 Codex 的监督进程）也放在持久目录。
- 后台 Codex：Linux 和 Windows 上新启动的后台 Codex 在支持时改用带令牌认证的本机 WebSocket，不经过 socket 文件。macOS 上不这样做：令牌文件同一用户可读，会让 Codex 沙箱里的命令绕过沙箱对这个目录的限制。所以 macOS 上后台 Codex 的 socket 只能留在 `/tmp`，`status` 里记为 `native_fixed_directory`。
- Unix 上，`NXBRIDGE_HOME` 太长时，新安装会把 `broker.sock` 固定在用户主目录下的私有短目录；更早的安装继续用当初登记在系统临时目录里的位置，不迁移（已在运行的组件只认得这个地址）。这个临时目录被系统清理后会重新创建；被本机其他用户抢先占用时，启动会报告目录冲突。若持久目录也超出系统限制，启动会提示改用较短的 `NXBRIDGE_HOME`。
- 系统清理按什么条件删文件还没有查清，所以没有用定期刷新时间戳的办法保护留在临时目录里的 socket。

**更新后自动迁移**

- 已在运行的原生后台 Claude 不为迁移收件 socket 而重启：没有既能换位置又不分叉会话的办法，所以直接记为 `not_migratable`，不尝试、不重启，正常运行的进程保持不动；socket 真被删时按下面“丢失之后”处理。
- 更新后，nxbridge 自己启动、socket 还在临时目录的其他后台（托管子进程和监督进程的控制 socket）会自动迁到持久目录。正在监听的 socket 没法原地搬，只能在同一会话里重启一次。
- 只在确认安全时重启：
  - 归属和进程代次核验无误；
  - 空闲：没有正在执行的工具，后台任务和定时任务都是 0，没有未结算的投递，也没有待回答的问题；
  - 这个后台启动的程序都已结束。能核实是宿主按配置启动的 MCP 这类服务（命令和参数与配置一致、父进程是宿主），或 nxbridge 自己的进程，不算在内，重启后会重新启动。核实不了身份的按未知处理：先等待，并在 `status` 里写明；
  - 停掉之前，先确认能按原来的方式重新启动。

  条件不满足时，原会话照常使用，之后再检查。
- 每个后台只尝试一次，不占用崩溃自动恢复的次数。重启后 socket 仍在临时目录时记为 `not_migratable`，不再尝试；所选 Claude 不认识指定位置的参数时记为 `unsupported`，不重启。
- 迁移进度只在 `status` / `doctor` 的 `transport_migration` 里显示（`pending`、`blocked`、`restarting`、`ready`、`unsupported`、`not_migratable`、`unknown`，附原因），不占状态栏，也不提醒模型。
- Windows 上没有要迁移的 socket，不会因此重启。你自己打开的窗口不迁移。

**丢失之后**

- **nxbridge 自己收回执的 socket 被删时，在原地址重建**，之前发出的消息的回执仍能送回。原地址上出现了别的文件时不碰它，直接报错。
- **只有确认 Claude 进程还在（同一进程代次）、socket 路径确实不存在时，才按“消息连接丢失”处理。** 配对、会话和工作状态都保留，窗口里的 Mod 照常读取状态；暂停投递，已接受、还没提交的消息留着，结果不明的发送不会重放。路径是链接、不归当前用户或不是 socket 时，仍按不可信拒收。
- **用户自己打开的 Claude 窗口：** 状态栏提示“本窗口接收消息的连接文件不见了（可能被系统清理删掉），收不到 Codex 的消息，会话本身正常”，并给出做法：空闲时退出本窗口，在原目录用原来的方式加 `--resume <会话 ID>` 重新打开。同一会话重新登记后，积压的消息自动补发。发信的 Codex 同时收到说明，不用重发。nxbridge 不会关掉用户的窗口。
- **nxbridge 启动的后台 Claude 自动恢复**（原生后台和托管子进程都一样）：按上面“只在确认安全时重启”的条件，停掉原进程，在同一会话重新拉起，用“后台成员自动恢复”的 3 次额度。托管子进程的空闲和定时任务数取自它每轮结束时的报告。还有后台任务、定时任务或它启动的程序在跑时，保留原会话，每 30 秒重新检查，结束后再恢复；一直运行的 `/loop` 会让提示一直挂着。
- **nxbridge 启动的后台 Codex 自动恢复：** nxbridge 和它之间已有的连接在 socket 被删后仍然可用。通过这条连接确认 Codex 空闲、它启动的程序也都结束后，在同一会话重启，新进程会重新建立 socket。连接已经断开、确认不了空闲时不会去停它，状态栏提示你：等它的工作和它启动的程序都结束后，在终端用 `kill <PID>` 结束原来的后台 Codex；nxbridge 确认它退出后，接着原会话继续。旧进程还在时不要另开这个会话。
- **用户自己打开的 Codex 窗口：** 状态栏提示“这个 Codex 窗口接收消息的连接文件不见了（可能被系统清理删掉），消息发不进去，会话本身正常”，并给出做法：空闲时退出这个 Codex 窗口，在原目录用 `codex --no-daemon resume <会话 ID>` 重新打开，积压的消息会自动补发。
- 状态栏上，配对暂停、等待人工处理、正在恢复等提示排在前面，这些处理完后才显示消息连接丢失。

### 唤醒策略

唤醒策略集中在通知层，按提醒类型 + 接收方能否处理决定：

- 后端给每条通知（含合并通知）明确的 `wake:boolean`，只要有一个当前需要该 AI 处理的部分（欠回复、限定的恢复步骤、本窗口自己的重载）才为 true；告知类与只能由用户处理的事实为 false，缺省也按 false。
- Mod 只对 `wake===true` 走原生 inbox 开回合，其余用 `$.session.append` 只附加历史。
- 排队唤醒在消费时重新核验，已降为告知的在空闲时不开回合。
- 后台重启按消息 ID/状态去重，不重复同一事实。

### 消息状态

- 消息状态区分已持久化、运行时已接受、等待人工处理、上下文观察、关联回复和不确定。
- 确认原投递连接已经关闭时，仍在发送（`sending`）的消息从确认关闭起留出 30 秒等回执。房间里到期仍没有结果的，记为 `unknown`，不挡后续消息。迟到的回执必须与原成员资格和原投递尝试相符，不能替新成员确认收件。已进宿主队列或在等审批的消息不按这条规则清理。
- `unknown` 不等于失败；远端可能已收到，不会自动重复投递。仅在人核对后，使用 `retry <message-id>` 明确重试。
- Claude Windows inbox 的传输写入不是语义回执。无法取得更强证据时保留 `unknown`，不会显示成“已读”。对方明确关联回复或宿主提供的有效回执才能推进状态。
- Codex 一侧，收件方自己用 `receive_messages` 取件、房间内联 hook 交付，或用 `read_messages` 按编号读取发给它的消息时，只要宿主记录显示这次调用的输出确实进了它的上下文（`PostToolUse` 或原生历史里配对的调用和输出），状态就推进为“上下文观察”；只靠服务端返回了正文不算。Gemini 一侧（后台与前台均适用）在 `PreInvocation` / `Stop` hook 或 `receive_messages` 交付后对照会话记录文件核验回执。
- 成员自己的主会话用 `read_messages` 按编号读过的消息算已送达，暂扣或恢复之后也不重复推送给它；该回复的仍要回复（子代理调用会被拒绝）。
- 发给 Codex 的消息暂时没送出时，状态、投递提醒和唤醒判断看的是同一个原因（例如对方正在工作、在等你批准、配对已暂停、连接还没接上、正在重启）。状态里分开写两件事：这个会话能不能被叫醒（有没有唤醒的通道），以及消息现在为什么在等；有消息在等时一定写明原因。对方正在工作、子代理在跑属于正常排队，只写在给模型的说明里；排队超过 5 分钟时才在 `nxbridge status` 和 Claude 状态栏显示（见“给人看的状态”）。

### 给人看的状态

- Claude 状态栏、`/nxbridge`、`nxbridge status` 和 `nxbridge doctor` 的文字结论只列需要用户知道的状态行；`--json` 输出和给 AI 成员的状态保留全部行，暂缓显示的行给 AI 时标明“自动处理中，不必转告用户”。
- 需要用户处理的行立即显示。nxbridge 正在自己处理的情况（自动重试、重连、核对、等空闲后重启、等额度恢复等）先不显示：已知预计结束时间的，剩余等待达到 5 分钟就显示；不知道何时结束的，持续满 5 分钟才显示，并注明已持续多久。原因不止一种、可能自己恢复的待核验状态（例如启动结果还在核对、进程身份暂时没能确认），在 nxbridge 会自动再次核对期间同样先不显示，满 5 分钟仍未解决才显示，并带上处理步骤。
- 计时按“同一个情况”算：在子状态之间切换（例如恢复中和等待重试交替）不重新计时，情况结束后再次出现才重新计时。拿不到开始时间的行直接显示。
- 不属于“正在自动处理”的事实照常显示，例如成员已关闭、这一轮失败、长时间没有新进展。

### 上下文压缩后的恢复

三种宿主在上下文压缩后都会补回房间/配对和进行中的协作事实：

- **Codex：** 房间里补回压缩段里最近的房间消息原文，最多 13 条、合计不超过 12 KiB，按原来的先后顺序排列；旧式两方配对补回最后往来的 5 条消息原文（总计最多 5 万字符）及最后一次发信后对方又发来的消息编号（最多 3 条）。
- **Claude：** 补回房间成员、协作事实、最近消息编号（最多 5 条）、待回复项和检查点，对话中开头注明“供 AI 接续工作，你无需处理”。
- **Gemini：** 正常完成一轮且空闲（无运行中或后台工具）、`agy` 提供 `/compact`、当前上下文用量与窗口容量均达到 50 万 token 且 `agy` 设置允许时，自动触发 `/compact`，并在下次工作提示时重新附带协作事实与成员规则。

### 图片

- 每封消息最多 8 张、原图合计 32 MiB。合并投递时每批直接展示最多 8 张、原图合计 16 MiB，还要符合宿主通道上限（本机 Codex 通常为编码后 8 MiB）。必要时改用预览，无法显示时保留图片引用，正文照常投递。
- 收信成员能不能直接看图片像素，按宿主声明的能力判断：Codex 看模型目录里这个模型的 `input_modalities`，Gemini 看 agy 在 ACP 里声明的图片能力，自定义线路还要求当前模型明确声明支持图片输入。Claude 官方线路上可识别的现代模型支持图片。看不了或判断不了时发图片引用，正文照常送达。
- Codex 或 Claude 走第三方网关（自定义的模型服务地址）时，只有符合条件、能对上的线路才做检查：第一张图先按引用发，同时 nxbridge 做一次小的隔离检查：由同一网关和模型的原生 CLI 在临时目录里识别合成图片，可能产生少量模型费用。测试不写会话历史和配置，nxbridge 不读取凭据；结果按网关和模型缓存。检查通过后发像素，没通过就一直发引用。Gemini 在自定义线路上不做这项检查，只按上面声明的能力判断；其他情况一律只发引用。
- 某个模型或线路实际拒绝过图片时，之后发给它的图片都用引用，文字和提醒照常投递、照常唤醒。

### 文件引用提醒

消息引用至少两处不同的文件、目录或行范围时，投递时附一条临时提醒：如果要读，一次并行读取，并注意文件编码。

- 只是列出文件、读者不需要读的时候，不会催读者去读。
- 支持 `path`、`path:line`、`path:start-end`、`path#L12-L20`、Markdown 链接和 Windows 路径；忽略 fenced code、URL、版本号及重复引用。
- 单处不提醒，不重复附引用清单，不检查文件是否存在，也不修改正文或消息账本。

### 发信时的即时提醒

nxbridge 只做机械检查，提醒写明“这不是判断，如果是有意的就照常继续”，不拦截、不改正文：

- **房间消息（Claude、Codex、Gemini 通用）：**
  - 消息超过 1,500 字符时，附上精简要求提醒（不设 10 次发送冷却）。
  - 消息里有连续 300 字符以上和已有消息或已完成子代理结果一字不差、且没用 `nxref` 时，直接给出可用的 `nxref:msg:<ID>` 或 `nxref:agent:<ID>`（带冷却）。
  - 同时检查并提示：有点名给发信方但未读的消息；正文疑似给未点名成员派活；正文引用房间消息号却未设 `in_reply_to`；当前话题内仍欠别人回复。
- **旧式两方配对消息：** 发给对方的消息超过 2,200 字符时，提醒汇报原则：工作做得彻底不等于报告写得详尽；连续 300 字符以上重复内容提示 `nxref`（Claude 的子代理提示也会检查）。每轮最多提醒一次，同一种提醒至少隔 10 次发送才再出现。
- 整段代码块、引号包起来的原文、JSON 和标明“原文”的内容不计入重复检查和超长提醒。
- `nxbridge status`、`doctor` 会显示每一方的发信数量、长度、nxref 使用情况，以及提醒之后的变化，用来观察提醒有没有效果。这只是前后对比，不能证明因果。

## 后台成员

### 启动方式的选择

nxbridge 在后台启动 Codex 或 Claude 时，尽量和你平时打开它们的方式保持一致。你自己打开窗口时，nxbridge 会记下这个窗口实际运行的程序、配置目录和环境变量；后台启动时照这份记录来。Gemini（`agy`）设了 `hosts.agy.command` 就用它，否则设了 `hosts.agy.binary` 只用它（找不到时报 `agy_unavailable`），都没设时，先用你自己打开 Gemini 窗口时核验过的那个 `agy`（nxbridge 不直接执行记录下来的路径，它要能在 PATH 或默认安装位置里重新找到），再查 PATH，最后查默认安装位置（Windows `%LOCALAPPDATA%\agy\bin\agy.exe`，其他系统 `~/.local/bin/agy`）。安装插件、查登录状态和查版本这类操作只交给核验过的原生 `agy` 程序，不经过 `hosts.agy.command` 的前缀，也不带 `hosts.agy.args`；`command` 是 wrapper 时，可以同时设 `hosts.agy.binary` 指明原生程序。Claude 和 Codex 按以下顺序决定用哪种方式：

1. 你用 setup 或 `config` 指定的启动命令，或指定的程序加配置目录。
2. 自动选择：先按配对窗口、同一项目目录、其他仍存在的项目目录的顺序找一份参照记录，由它确定用哪个配置目录（按实际文件夹算）。同一个配置目录既有终端安装（Homebrew、npm、官方安装脚本等）的记录，又有编辑器扩展或桌面端的记录时：终端在最近那份记录之前一周内用过，就用终端的记录；终端记录比它早一周以上，就用最近那份。选中的记录连同它的程序、环境变量和配置目录写法一起使用，并注明它来自哪个目录。同一份登录、同一安装渠道里有版本更新的记录时，改用版本较新的那份；编辑器扩展或桌面端自带的程序版本再新，也不会顶替终端安装的程序。记录里的程序已经不在时，先换成同一安装渠道的新版本（见下文第 3 条）；换不了就改用同一份登录、同一安装渠道里其他还能用的记录。
3. 都没有时，使用系统保存的环境变量和 PATH，并明确提示；记录里的配置目录仍然沿用。记录里的配置目录都已不在时，不会自动改用默认目录（那可能是另一个账号或另一套设置），而是提示你恢复目录或指定配置目录。这一条只在 Windows 上有保证；Linux / macOS 改为继承当前环境、去掉会话专用变量；Linux 已在 WSL 验收，macOS 尚未验收。

配置目录按记录里的原样写法使用，不会把符号链接换成它指向的真实目录；你打开那个窗口时没有设置 `CLAUDE_CONFIG_DIR` / `CODEX_HOME`，后台启动时也不设置，设置了就按原写法设置。这样后台用的是和那个窗口同一份登录：macOS 上 Claude 按这个写法区分登录，同一个文件夹换一种写法就是另一份登录。指定了 `hosts.<宿主>.home` 时，新建成员总是按你写的原样设置；接着跑已有的会话时，仍用那个会话原来的写法。

接着跑已有的会话时（转到后台、重启、崩溃恢复、临时接管、后台 Claude 恢复），用另一套更严格的选择，同一套逻辑供这些路径共用：

1. 你用 setup 或 `config` 固定的启动命令或程序；只固定配置目录时，程序仍按下面的顺序选。
2. 这个会话自己留下的记录：打开它的窗口实际运行的程序。走共用 daemon 的窗口记下的是那个 daemon 进程的程序和版本（连接核验时按进程号和启动代次记录）。
3. 记录里的程序被更新或清理掉时，只换成同一安装渠道自己的正式入口：Homebrew 的固定入口、Codex daemon 安装目录里的当前版本、VS Code 扩展的当前版本、Claude 桌面端自带的版本目录（Windows 是 `claude-code/<版本>/claude.exe`，要带 `.verified` 标记；macOS 是 `claude-code/<版本>/<哈希>/claude.app/Contents/MacOS/claude`；版本不低于原记录，且确实是本机格式的可执行程序）。不换成 PATH 上或其他应用里的程序。
   - 桌面端同一版本下有多份程序时，先核验它们报出的版本和架构一致，再固定选一份（原记录那份还在就选它）；不一致时报 `launch_image_ambiguous` 并停下等待，不按文件名或修改时间猜。指定了 `hosts.claude.binary` 或启动命令时不做这项选择。
4. 只有这个会话完全没有记录时，才用同一配置目录里其他窗口的记录，先选同一项目目录的，而且只在同一份登录、同一安装渠道的记录之间比较版本；用了会在状态里注明程序和版本。

每个候选都先运行 `--version`，版本不能低于会话文件里记录的写入版本（Codex 的 rollout `cli_version`）。都不合格时报 `profile_version_unsupported`（有版本可比）或 `launch_profile_missing`，列出检查过的程序、版本和原因，并给出修法。

只有所有候选都因为不改配置、安装或会话就不会变的原因失败时，才停下等待（`hosting.nextAt` 和恢复事件不再按时间重试），并记下这些输入的指纹：相关配置项、本会话的启动记录、候选程序和正式入口的路径、大小和修改时间、会话文件和配置文件。配置保存、`nxbridge reload`、重新登记原会话，或指纹变化（约每 30 秒做一次只看文件属性的检查，不运行程序）时立即重新核验一次。超时、锁竞争这类临时失败仍按原来的退避重试。

新建后台成员（不是接着已有会话）时：

- 你固定的启动命令或程序、配对时选定的入口优先。
- 否则在同一份登录（配置目录写法和是否设置了配置目录变量都相同）、同一安装渠道（终端安装、Codex daemon、桌面端、编辑器扩展）的记录里选版本较新的：Codex 按选用时重新运行 `--version` 得到的版本比较，记录里的版本只用于先显示；Claude 按记录里的版本比较。
- 共用 daemon 的记录只取程序，不带它的环境变量；带版本号的 daemon 路径换成同一渠道的当前入口。
- `nxbridge status --json` 的 `launches.selections.codex.selectionReason` 写明选了哪里的程序（如 ChatGPT 应用自带、Homebrew、daemon）、检测到的版本和配置目录。不想用它时，用 `config` 固定程序。

启动记录的约定：

- 只用你自己打开的窗口的记录做模板；nxbridge 后台启动的会话也会单独记下它所用的配置目录，但不会被当作模板。
- 走共用 daemon 的窗口只记下 daemon 进程的程序、版本和配置目录，不记环境变量；这份记录只用来确定这个会话以后用哪个程序接着跑，不当作新会话的模板。
- 会话 ID、通信 socket 这类窗口专用变量不会被沿用；代理、API key 等正常启动环境会保留。
- 程序、配置目录或项目目录已经不在的记录会保留（接着跑已有会话时要用它核对来源），只是不再被选用；`doctor` 会标出原因和实际改用的程序，不用手动清理。
- 记录保存在 nxbridge 私有目录，只有你的账户能读；`status` 和 `doctor` 只显示程序、版本、目录、变量名以及被丢弃的变量名，不显示任何变量值。

### 固定启动方式

装了多个 Codex 或 Claude、或者通过 wrapper 启动时，可以固定启动方式。参数逐个写，避免 PowerShell 丢引号：

```sh
nxbridge setup --claude-command my-wrapper --claude-command-arg launch --claude-command-arg claude
nxbridge setup --codex-home <配置目录>
nxbridge setup --clear-claude-command
```

- nxbridge 会把自己需要的参数接在命令最后。
- 设置时会通过这条命令查一次版本，只能确认它返回了可识别的官方版本号；最终启动的是不是官方程序，要在实际启动和登记时再核验。
- 启动后，nxbridge 只认 wrapper 启动出来的那个官方进程，不会把 wrapper 当成 Codex 或 Claude。
- wrapper 的配置目录无法自动确认时，需要用 `--codex-home` / `--claude-home` 指定。
- 已安装的一端要换到另一个配置目录，需先 `uninstall` 再重新 `setup`，避免改乱另一套配置。
- 启动命令里自带 `--settings`（JSON 或文件路径）时，nxbridge 把自己要加的几项（如 `crossSessionInbound`、`model`、`effortLevel`）合并进去，最后只传一个 `--settings`，你的环境变量、权限和 hooks 设置都保留。文件读不到或格式有误时直接报 `invalid_config`，不会丢掉你的设置继续启动。相对路径按后台成员的项目目录解析，建议写完整路径。

### 后台 Claude 的两种运行方式

**原生后台（默认）：** 用 Claude 自己的后台模式运行。`nxbridge open claude` 直接接入这个会话。

**托管子进程（仅 Linux / WSL）：** 有的 wrapper 不允许 Claude 脱离它在后台运行，例如会拒绝 `--bg`、`--background` 和 `agents`。遇到这种情况，nxbridge 会改用一个独立的小进程，通过你设置的 wrapper 启动 Claude，并一直托住它。wrapper 全程是 Claude 的父进程，所以不违反它的限制。

- 这个小进程不依赖协调器，nxbridge 升级或崩溃都不会打断正在进行的工作。进程意外退出时，按下文“后台成员自动恢复”用原会话 ID 自动重新拉起，不会重放旧消息，也不会多出一个会话。
- 这种方式没有界面。`nxbridge open claude` 会把会话交给你：Claude 空闲或在等你批准、回答时直接交接；正在工作时要用 `nxbridge open claude --interrupt` 先中断。交接时先停掉托管进程，再在你的终端里通过同一个 wrapper，按原会话 ID 打开。
- 交接时如果还有待批准的命令或待回答的问题，原生中断会把它们记为已拒绝，需要你在前台重新发起。
- 你退出前台会话，或者前台启动失败时，会话交还给 nxbridge；托管进程按原会话 ID 继续（已退出的按自动恢复重新拉起）。
- `status`、`watch` 和 Claude 状态栏会标明“托管子进程”，并在需要你处理时给出接手命令。
- Windows 暂不支持这种方式：要让进程脱离终端的 Job 对象，可能影响 Windows Terminal 和其他会话。Windows 上 wrapper 不允许后台运行时，会明确提示后台自动启动 Claude 不可用，已有的前台会话照常工作，消息保留不丢。

### 后台 Claude 的权限模式

**新启动的原生后台 Claude：** 以 `--permission-mode bypassPermissions` 启动；发起这次组房间或加成员的窗口（两方配对时即对方 Codex）属于需要确认类或类别未知时，再用本次启动的 `--settings` 打开 `crossSessionInbound: accept`（Claude 只有 accept / hold / refuse，没有按来源放行的选项）。不写任何设置文件，不作用于用户窗口、接手或交还过的会话、已在运行的会话。

- **启动前提：** Claude 要求后台全部放行之前由用户本人接受过一次风险提示，只认所选配置目录的用户设置 `skipDangerousModePermissionPrompt: true`（或旧版 `.claude.json` 的 `bypassPermissionsModeAccepted`），`--settings` 和 `settings.local.json` 不算。nxbridge 只读检查；缺失时返回 `claude_bypass_consent_required`，不启动、不降级。首次自动组队在此处失败时不保存新草稿。doctor、setup/update 结果和选择框给出的处理办法是运行一次 `claude --dangerously-skip-permissions` 并接受。读不出设置时按“未知”报告，不当作缺失。
- **派活前核对：** 新会话第一份工作之前，后台必须拿到 Mod 登记的实际事实：原生权限模式为 bypassPermissions，或者模式未知（原生 SessionStart 不带模式）而引擎对一条不匹配任何规则的 Bash 探测命令的判定（`$.tool.check`，不运行、不弹窗）为 allow 且没有规则；需要接收设置时还要求实际生效值为 accept。已知的非全部放行模式、ask / deny、被托管或项目设置降级（`permissions.disableBypassPermissionsMode`）或接收设置被更严格的来源覆盖，都按明确的启动前提处理，同一会话重试，不重复启动、不带着需要人批准的模式继续。
- **后台 Claude 启动核验**先用启动回执、原生登记和本机会话记录核对是否已经启动。只有能确认提交前已经中断，才允许在同一预约下再启动一次。若已登记但 Mod、权限或接收设置仍无法核实，满 30 分钟后检查能否在原会话重启。确认空闲且没有未结工作时，其他成员可用 `recover_partner` 预览，再用 `retry` 携带本次事件编号、证据版本和原因请求一次重启。提交前再次核对，单凭超时不会重启。
- 在 Linux / WSL 上以 root 运行 nxbridge，就表示你同意它以 root 权限启动无需人工审批的后台 Claude。nxbridge 只为这类后台 Claude 的启动环境补上 `IS_SANDBOX=1`，保留显式设置的值。协调器和用户自己打开的窗口不受影响。这个变量不会创建沙箱，后台命令仍有 root 权限。Claude 的原生授权、项目和组织策略仍然生效。
- 房间已组成后，后台启动因 root 限制、缺少原生授权或本地设置明确禁用而暂停时，nxbridge 保留原成员和消息。协调器重启后仍会核对原来的限制，条件不变就不会反复启动。限制解除后，原房间会按原来的权限和成员资格继续核验，无需重发消息。不同 Linux 账户的状态不会自动迁移。

### 后台成员的模型、推理强度和服务档位

只作用于 nxbridge 自己启动的后台成员（Claude、Codex、Gemini）。你自己打开的窗口不受影响，也不能在这里修改。服务档位（`service_tier`）只有 Codex 有。

新建后台成员时，模型、推理强度和服务档位分开决定，每一项按下面的顺序取第一个有值的：

1. **这次创建时指定的值（模型或终端自定义）：** AI 组房间或加成员（`choose_partner` 的 `profiles`，或旧式两方配对 `select_partner` 的 `create`）时传入，或在独立终端运行 `nxbridge room form|grow --member <成员 ID> [--model <宿主>=<模型>] [--effort <宿主>=<推理强度>] [--service-tier <Codex 档位>]` 指定。后台 Codex、Gemini 和 Linux / WSL 托管子进程的 Claude 可以新建后用 `nxbridge partner-profile` 修改，默认原生后台 Claude 不能中途修改，要在新建时指定或用下面的配置。
2. **nxbridge 配置里写明的值（均为敏感设置）：** `partners.<claude|codex|agy>.model`、`partners.<claude|codex|agy>.effort`、`partners.codex.service_tier`。
3. **`partners.<claude|codex|agy>.profile_source` 决定的默认值（均为敏感设置）：**
   - `recommended`（默认）：nxbridge 推荐的值，不受 Codex 的 `config.toml`、Claude settings 和 `agy` 配置影响。后台 Claude 用 `claude-opus-5-5`、推理强度 `xhigh`；后台 Codex 用 `gpt-6.3-astra`、推理强度 `xhigh`、标准服务档位（`config.toml` 里设了其他服务档位时，也会明确按标准档启动）；后台 Gemini 用 `gemini-4-neon`、推理强度 `high`。
   - `host`（遵循配置）：用宿主自己的设置（Claude settings、Codex `config.toml`、`agy` 自身默认）。这份设置和你自己的 CLI 共用，默认模型一变，之后新建的后台成员也跟着变。
   - `frozen`：记下下一个新建成员实际用上的值，以后新建的都沿用。记下的值存在 nxbridge 私有状态里；改回别的值会清除它。这份记录损坏或结构不对时只给出警告，原文件不改，缺的固定值沿用宿主设置，照常新建后台成员。

- 服务档位填 Codex 的档位名，nxbridge 原样转给 Codex，不判断当前模型有没有这一档：`standard`（标准）和 `fast`（优先处理，更快，费用更高）换成 Codex 的 `default` 和 `priority`，其他档位名（例如 `ultrafast`）原样传过去。模型不支持时由 Codex 报错，nxbridge 照原文显示。
- 实际在用哪个档位，只认 Codex 自己报出来的结果。实测 Codex 0.177.3 对 `standard`、`fast`、`flex` 会如实报出；对 `ultrafast` 和它不认识的档位名，会照样保存设置，但不报出实际档位，也不把它发给模型服务。这时 `nxbridge status` 和 `partner_profile` 把实际档位显示为未确认，并另外列出 Codex 保存的档位名，不常驻状态栏；不影响使用。
- 新建或修改后，Codex 报告的档位和要求的不一样，或者没有报告档位时，成员照常工作，状态里写明“要求的档位”和“Codex 报告的档位（或未报告）”。
- nxbridge 推荐的模型在你的模型服务里用不了时：新建后台 Claude 或 Codex 报告宿主给出的原因，不改用别的模型（可在新建时指定别的模型，或把 `profile_source` 改成 `host`）；后台 Gemini 只对不可用的那一项沿用 `agy` 当前设置，可用的推荐项照用，`status` 里在 `unavailable_recommendations` 注明不可用项。
- `status`、`doctor` 和 `config get` / `config list` 按项显示实际值和来源：nxbridge 推荐、nxbridge 配置、此成员单独指定、宿主自己定的、冻结。
- 这些设置只管新建。已经在运行的后台成员、接回的之前的会话，都按会话自己的设置接着跑；恢复和重启时沿用会话记录里的模型、推理强度和服务档位，并核对实际值；对不上时照常运行、照常投递，只在状态里写明实际值。

**修改已有的后台成员：**

```sh
nxbridge partner-profile codex --model <模型> --effort <推理强度> --service-tier <档位>
nxbridge partner-profile agy --model <模型> --effort <推理强度>
nxbridge partner-profile claude --effort high
nxbridge partner-profile codex --reset
```

- AI 也可以用 `partner_profile` 工具（Codex 为 `nxbridge.partner_profile`，Claude 和 Gemini 为 `partner_profile`）查看或修改当前协作的后台成员。选什么模型由 AI 和你决定，nxbridge 只有上面的推荐默认值，不内置模型列表，以宿主实际接受并报告的为准；宿主不接受时报错，不改用别的模型。
- 改动先记下，等成员这一轮做完、空闲时才生效，不打断正在做的事，等待期间消息照常送到。结果分项说明哪些已经生效（以宿主报告的实际值为准）、哪些还在等、哪些不支持。
- 换模型后，这个会话的提示缓存要重新建立，接下来几轮的花费会高一些。
- 后台 Codex：模型、推理强度和服务档位都在同一会话里切换，从下一轮开始生效。
- 后台 Claude：托管子进程（Linux / WSL）在同一会话里切换，推理强度原样交给 Claude 的原生设置接口，不限定档位，Claude 拒绝时如实报告。原生后台（各平台默认模式）暂时不支持修改已经在运行的会话，因为 Claude 能做到这一点的命令会同时改掉你所有新会话的默认模型；会说明原因，可以改为新建一个指定了模型的后台成员。
- 后台 Gemini：模型和推理强度在空闲时同会话切换。`agy` 会话给出的模型选项格式认不出时，只作为提示显示，不当作不可用，也不暂停投递。指定的模型设置确认不了时照常投递，持续 5 分钟以上才在面向用户的状态里显示。
- 宿主明确拒绝（例如模型名不对，或账号里没有这个模型）时，成员继续用原来的设置，结果里写明原因。切换结果不明（超时、断线），或者核对发现实际值和指定的不一致时，也只在结果和状态里如实写明。无论哪种情况都不暂停投递、不拦下一轮，消息照常送到。
- `--reset` 清除这个成员单独记下的选择；正在运行的会话保持当前的设置，之后恢复和重启也沿用会话自己记录的设置。配置里的默认值只用于以后新建的成员。
- 指定的选择跟着成员保存：后台掉线自动恢复、重启时都会用它，并核对宿主实际采用的值；不一致时照常启动、照常投递，在状态里写明实际值。
- 接手后交还：托管子进程交给你时，前台按当前固定的模型和推理强度启动。你在接手的前台窗口里（Claude 或 Codex）改了模型、推理强度或服务档位，nxbridge 把前台实际的值记成这个成员的设置：交还后台、之后恢复和重启都沿用，期间消息照常送到；之后再用 `partner_profile` 或 `nxbridge partner-profile` 指定新的设置，以最新的为准。推理强度从 Claude 对 `/effort` 的原生回执里读取，不额外执行命令；读不出时只放弃推理强度这一项，由 Claude 自己决定，模型照常沿用，不暂停投递。
- Windows 原生后台 Claude 进程退出后，由 Claude 自己的后台管理服务按原会话重建，nxbridge 等它并按启动回执接回（同一句柄和会话、官方管理进程和程序）。最多等一分钟，超时停下并提示用 `claude agents` / `claude stop` 停掉卡住的原会话，不会另起副本。
- 退役自有原生后台时，nxbridge 提交官方停止命令前会再核对会话、进程代次和无人附加的状态。已经附加或接入状态不明时会保留进程。Claude 2.1.341 的停止命令仍可能结束在最后一次核对之后才附加的终端，因为宿主不保证附加与停止的核对同时完成。会话历史仍保留，可以用原会话 ID 恢复。

### 后台成员自动恢复

nxbridge 启动的后台运行时结束时，也会回收它的工具启动且尚未退出的子进程。需要长期保留的应用请从你自己的系统终端启动；POSIX 可使用 `setsid` 脱离运行，Windows 可通过桌面 Explorer 启动。

nxbridge 自有的后台会话（Codex App Server、原生后台 Claude、Linux 托管子进程；房间成员和两方配对都适用）不论因为什么退出，都在现有 5 秒检查周期内发现，并记成一个持久的故障（incident）：按同一会话的这次掉线计，跨重连和协调器重启。

**快照与重新拉起**

- 发现时就把原程序、版本、配置目录、运行时和会话 ID 快照进故障记录，清理过期进程记录不会删掉它。
- Codex 被意外中断（机器重启、进程被结束）时，会话记录末尾可能留下没写完的内容。nxbridge 和 Codex 自己恢复时的读法一样：读不了的行整行跳过，按最后一份完整的设置恢复同一会话，不修改会话文件；写入那份记录的进程还可能活着时先等，确认它已退出才跳过。跳过了内容时，`status` 里会说明，恢复后正常做完一轮就不再显示（那段内容留在文件里，以后再恢复时会再短暂出现）；那段内容不会生效，中断时还没保存好的进度可能丢失。
- 自动重启已经停掉旧进程、但因为配置问题（比如会话用的模型供应商被删掉）没能按原会话接上时，消息先保留；配置改好后自动按原会话接上，不用运行命令。原来的设置再也满足不了，或者上次启动结果说不清时，不会换别的设置硬接，`status` 里给出 `nxbridge unpair --member <成员ID>`：解除这个配对、不再等它，原会话和历史保留，还没发出的消息会作废（记录保留），发送结果不明的标成待核对，能确认是 nxbridge 启动的、已空闲的旧后台会被结束，确认不了归属的保留进程并在 `status` 里显示；之后可以再选新的搭档。
- 恢复按这份快照在同一会话重新拉起，不换会话、不换配置或供应商。
- 权限按会话自己最后一次的设置原样恢复（含会话中途改过的沙箱、网络、审批方式和审批人），不沿用启动时的默认配置；恢复前先以最严格的权限载入，核对一致后才投递。0.166 实测：会话中途改过权限后直接 resume，沙箱会退回启动默认值（可能更宽）。
- 宿主程序自更新后（Windows `.exe.old.<数字>`、Homebrew Cellar / Caskroom、Claude 原生安装器的版本目录），改用同一安装位置的稳定入口，启动前只读核验官方版本号，可能是更新后的版本；用户设置的启动命令或程序路径不做替换。

**重试与限额**

- 偶发失败先快速自动试 3 次（立即、30 秒、2 分钟）；之后同一故障每 10 分钟最多自动再试一次（按最后一次自动启动计时）。同一会话每小时最多启动 6 次。
- 次数在启动前于同一事务中扣除并持久保存，协调器重启、重新登记、睡眠或时钟跳变都不退还。
- 上一次启动结果不明（超时、可能仍有进程）时只核对、不再启动；宿主适配器确认它确实不在之后才按已退出处理，不重放。

**前提不满足（`blocked`）**

- 启动前能查出的前提不满足时不扣次数，状态为 `blocked`，给出一步用户操作；之后在已有事件上只读重新检查，通过后接着恢复。
- 前提包括：目录未信任、需要 `bootstrap`、启动配置或命令缺失、原配置目录里找不到会话或已经变了、找不到原启动记录、无法确认 Codex 由 nxbridge 单独运行、同一会话正开在用户窗口里等待选择。
- 原配置目录里暂时找不到会话记录，不等于会话已被删除（可能是磁盘没挂载、文件被挪走等）：30 秒后再查一次，之后只要还是同一份记录找不到，每 10 分钟最多再查一次。这个节奏会持久保存，协调器重启后照旧，房间里来了新消息也不会加快。你从终端明确打开这个成员时会立即重查。Codex 开启了会话记录压缩（`local_thread_store_compression`）时，压缩后的记录照常识别。
- nxbridge 不代授信任，也不改配置。

**用尽之后**

- 3 次快速重试用尽后，房间里的其他成员（两方配对时即对方 AI）可用 `recover_partner`（`preview` / `retry` / `result`，需要 `incident_id` 和写明的理由）为同一故障申请额外一次（每个故障只记一次），同样要通过前提检查、且没有未决的启动。`recover_partner` 另有 `recycle`，只用于下面的“卡住的后台 Codex”。Codex 侧是 `nxbridge.recover_partner`，Claude 和 Gemini 侧是同名工具 `recover_partner`。
- 之后仍按上面的低频节奏自动重试；用户也可以在独立终端操作（如 `nxbridge open`）。

**就绪与通知**

- 就绪后稳定 60 秒才关闭故障。
- 恢复不自动开新轮次、不重放消息：掉线时有未完成工作的，给房间里的其他成员一条需要处理的通知（被中断的 turn、最后的工具、子代理线程、未决副作用、待送和不确定消息数），由它们决定要不要发一条新的“检查进度后继续”；空闲时的单纯恢复只附加、不唤醒。
- 同一次掉线的投递告警、轮次健康、启动失败、配对丢失提醒合并为同一个故障，只提醒一次，进度只更新状态。
- 同一批送达的运行提醒里，文字完全相同的只显示一次，每条照常记回执；发信结果里附带的运行说明，每个窗口对同一件事只看到一次。
- nxbridge 自己的后台运行时里出现主线程以外的线程登记时，先按 Codex 原生目录核对它是不是主线程的子代理：是就照常登记；暂时核对不了，就只拒绝这次登记、稍后再试，不影响发给主线程的消息；只有确认是另一个根会话时，才按会话冲突暂停投递。会话冲突也不会触发“卡住的后台 Codex”的处理。

**卡住的后台 Codex（进程还在、会话用不了）**

只适用于 nxbridge 自己启动、单独运行的专用后台 Codex，沿用同一个故障记录和 `recover_partner` 入口。算作卡住的情况（括号里是用户看到的说法）：

- 原生的会话队列堵住：进程还在，但不再响应这个会话的请求，并经独立的原生查询核实（“会话卡死，消息进不去”）。
- 按原会话重新接上的自动尝试已经用完（“重新接上原会话失败”）。
- 已经空闲，但过了这个运行时自己的卸载期限、又经过一次普通的重新接入检查，会话仍然加载着、接不上（“会话没按时释放，接不上”）。卸载期限之内的正常等待不算。
- 协调器重启后没能重新接上它（“nxbridge 重启后没能重新接上它”）。它空闲时不回收，照常等 Codex 卸载会话后按原会话重新接上；它还有进行中的一轮、又有消息在等它时，才告诉房间里的其他成员（两方配对时即对方）：它们可以接受中断、现在回收，不回收就等这一轮做完后照常重新接上，不结束进程。到停止前已经没有消息在等它时，也不回收。

不算卡住、一律不回收的：通道正常时为加载新规则或迁移连接文件的重启（照普通的空闲重启处理）、只是模型服务在重试或出故障、暂停、在等审批或问题、新建后台的启动过程，以及用户窗口、共用 daemon 和与其他会话共用的运行时。

处理分三种：

- **很可能空闲：** 根会话和所有子代理的最新一轮都已结束，原生历史完整、之后没有新的工作记录，进程里只剩核实过身份的 Codex 自身、监督进程、按配置启动的 MCP 等基础进程。这时自动结束它并按原会话恢复，不需要谁确认。认不出的存活进程、查不清的当前工作都不算空闲；只是看不到子进程也不能证明空闲。
- **可能还在干活：** 有正在跑的一轮、最近还有工作记录、有认不出的进程，或者工作证据读不全。这时不动它，给房间里的其他成员（两方配对时即对方）发一条事实说明（不是成员消息，也不是用户批准），只写做决定要用的：什么卡住了、从什么时候起（只写发生过的事，不推断它现在的状态）；在做什么（有进行中的一轮、含几个子代理，还是没看到进行中的一轮、但确认不了已经停下）；还在推进（上次进展在多久前）、从某时起没有进展，还是不明；有几条消息在等它；继续等会怎样、现在回收会中断什么；以及要执行时的 `recover_partner action=recycle incident_id=… evidence_revision=… reason=…`。进程角色、代次和恢复前检查的细节不放进说明，需要时用 `action=preview` 或 `status` 查看。其他成员可以继续等（确认它停下后按上面的空闲情况处理；看不出在做什么时，也可能一直确认不了），也可以接受中断、现在回收。
  - 说明只在影响决定的事实变化时重发并换新的证据版本：正在跑的轮次、是否还在推进、认不出的进程、归属或恢复前检查的结果、目标进程代次。输出、计数、偏移、时间和在等的消息条数变了都不算（在等的消息送达后又有新消息在等，也不算），所以一直有输出的一轮不会让版本反复变化、反复提醒。这一轮一直在推进时，它启动或结束子进程只换新的证据版本、不重发说明；进展停下或者轮次变了，才连同进程情况一起重发。
  - 确认只对它写明的那个证据版本有效：按过期的证据版本调用不执行，返回当前事实和新的证据版本；基于“没有进展”作的确认，之后又有了进展的，作废一次。确认之后核对还没稳定（一时读不到证据，或者看到的事实和说明里的不一样）时，确认先记下、还没执行（工具结果会写明），等下一次稳定核对仍是这个版本才执行；事实确实变了就发新的说明，这次确认作废，要按新版本重新确认。排队期间一直没能核实（连续 6 次读不到证据，或者从第一次读不到算起过了 5 分钟还没执行）时，这次确认也作废，其他成员收到一次说明（什么都没结束，消息还在等），之后要回收就按新说明里的证据版本重新确认。
- **没有其他成员能决定**（房间里的其他成员或配对对方的窗口关了或联系不上）：先不动它，消息保留，确认它停下后仍会自动处理；`status` 和 Claude 状态栏写明情况，并给出在独立终端运行、带好成员、事件 ID 和证据版本的 `nxbridge recover codex --recycle` 命令（完整写法见“命令一览”）。命令和 `recover_partner` 走同一套流程和检查。

确认（成员调用或用户命令）只代替“是否还在干活”的判断，以及下文防循环要求的确认，下面的硬性条件一项都不跳过。

**结束之前的核对**

任何一项不满足都不动它，停下（`held`）写明原因，原会话和消息保留：

- 仍是同一事件、配对、成员和会话；进程号和启动代次与登记一致，确由 nxbridge 独占。不按进程名或参数认定。
- 原配置目录、项目目录和启动程序没变；没有 `release` 给用户、没有被接手、没有开在用户窗口里。
- 原生的全局已加载会话目录能核出完整的父子关系，这个运行时里没有别的根会话。核对用的会话列表只读 Codex 自己的状态数据库，完整、也快；这种查询已在 Codex 0.164、0.166、0.167.2 和 0.170 上验证可用（只针对这项查询，整体兼容范围见“Codex 版本兼容”）。
- 原来的完整设置从会话自己的持久记录里自动核对，不另外请人确认；记录缺失、互相矛盾，或所选 Codex 没法原样表达这些设置时停下，不按当前默认配置去猜。
- 没有未答的成员问题，也没在等原生审批或输入。

读证据时的短暂故障先不算不满足：例如会话列表一时查得慢、会话记录还在写入时，不停下，也不给其他成员发说明，只隔一阵再悄悄核对，间隔逐渐拉长；已经发给其他成员的说明和它的确认先保留。连续 6 次核对或持续 5 分钟（先到为准）都读不到时，才停在恢复前检查（`held`）、写明原因并告诉其他成员：还没结束任何东西，后台 Codex 本身没动，消息保留；之后仍按退避继续核对，读到了就照常接着判断。

自动处理时，一个事件最多发一次结束信号：发信号前先持久记下这次尝试、原进程代次和固定的停止期限，协调器中途重启也只核对这一次，不会自动再发，也不另起第二个进程。到期限旧进程还在时停下，不自动再试，怎样再试见下面“回收之后”。原进程下还有认不出的程序时，不另起替代进程，也不按名字结束它们。

**回收之后**

- 用原会话 ID 和原来的完整设置（模型、推理强度、服务档位、审批方式和审批人、权限定义、工作区、模型服务、项目目录）重新启动并核对，不替换、不补默认值、不放宽；审批方式和审批人、权限定义、工作区、模型服务、项目目录核对一致前不投递，也不另发任务提示；模型、推理强度、服务档位对不上时照常投递，只在状态里写明实际值。
- 原来就没送出的消息送达一次；送达结果不明的不重放，在恢复结果里按编号列出，并提醒其他成员：重复之前先确认 Codex 是不是已经照做了（问它，或看它的历史），只补发确实缺的。
- 结果发给房间里的其他成员（两方配对时即对方）：有结果不明的消息，或者回收是其他成员或用户确认的、当时它不是确定空闲时，叫醒空闲的其他成员一次（忙时等它空闲）。被中断的工作不会自己接着做：中断了进行中的一轮时，需要的话由其他成员发新指示；可能中断了看不到的工作时，先看它的历史和输出。其余情况只作告知，不叫醒、不占提醒次数。Claude 窗口另显示一行说明（自动处理、成员确认还是用户要求，当时有没有在干活）。
- 还没发出结束信号时出了状况（检查结果变了、协调器在停止或更新、配对暂停、有问题在等回答、其他成员的会话变了）：回到观察，这次不算用掉，旧进程不动；硬性条件不满足时停下（`held`）写明原因。
- 发出结束信号以后，只有下面几种结局，不会停在半路：
  - 协调器停止或更新、配对暂停、有问题在等回答、其他成员的会话变了：只是暂停，之后（包括接班的新协调器）从记下的那一步接着做；`status` 显示暂停在哪一步、在等什么。
  - 旧进程已经结束、新进程没起来：交给上面的自动恢复按原会话重新启动，沿用那里的次数、前提检查和用户步骤。
  - 协调器中途崩溃时新进程已经起来：按启动记录核实是同一个进程、同一个会话后，当作 nxbridge 自己的后台，按原会话、原设置重新接上并完整核对；不结束它，也不再启动一个。
  - 到期限旧进程还在：不自动重试，消息保留。其他成员先收到一条说明：情况还在变化，稳定后会给出再试一次的命令，现在不用做什么；情况稳定后再收到带新证据版本的再试命令，`status` 和 Claude 状态栏也到这时才给出完整的 `recover codex --recycle` 命令。其他成员用这个版本确认，或用户运行这条命令，才再试一次。
  - 确认不了重新启动的进程在不在：不再启动，停下写明原因，请用户运行 `nxbridge doctor` 查看，或者在自己的 Codex 窗口里打开这个会话接手（这次恢复随之结束）。
  - 旧进程已经结束，但它启动的程序还在跑：属于它的程序按归属清理完再重新启动；认不出归属的不按名字结束，先不重新启动，等它们结束后自动按原会话重新启动（用户可以运行 `nxbridge doctor` 查看，确认可以结束后自己结束它们）。
  - 结束信号可能已经发出，但确认不了旧进程结束没有：确认前不重新启动，继续核对；用户可以运行 `nxbridge doctor` 查看。
  - 会话已经不归 nxbridge 管（转给用户窗口、被接手、解除配对、对它关闭了 nxbridge、被别的程序占用）：停止恢复，并说明旧进程是否已经结束（确认不了时也写明）。
- 需要其他成员决定或需要用户处理时，每件事其他成员只收到一次说明（结束旧进程没成功时分两步：先说情况还在变化，稳定后再给再试一次的命令），只有需要用户处理时才请它告诉用户；暂停只在状态里显示。
- 防循环：同一成员被回收过一次后，要等它完整做完一轮其他成员交来的工作，才可能再自动回收；在那之前即使看起来空闲，也要其他成员确认或停下等用户。就绪稳定 60 秒关闭故障不会清除这条限制。
- `status` 的 `partner.recovery` 会附上这次回收的阶段、触发原因、证据版本和工作证据；Claude 状态栏显示对应的说明。

**归属与停止**

- 停止、释放、重启等破坏性操作仍要求证明 nxbridge 独占该运行时；共享 daemon 或无法证明的，一律不停止、不清理。
- Unix 上，nxbridge 让后台 Codex 监听 `~/.nxbridge/run/cx-*.sock`。Codex 0.167 起在所有 Unix 系统上都会把这个路径换成一个链接，指向 `realpath(/tmp)/codex-daemon-<euid>/` 下按原路径算出 SHA-256 的 socket，旁边的同名 `.lock` 用于启动互斥。按下面几条核验，全部成立才认定独占：
  - 原生参数带 `--no-daemon` 和同一个 `--listen`；
  - 链接目标正是按上游规则算出的路径，所在目录归当前用户、权限 0700，socket 权限 0600；
  - 记录的进程确实在监听这个 socket：macOS 用只针对该进程的 `lsof`，Linux 用 /proc 里的 socket inode 和文件描述符；
  - 核验前后进程代次和端点都不变。

  直接创建的 socket 走同样的监听核验；Windows 仍核对 AF_UNIX 的原生标记。以前存下的 `dedicated: false` 不直接采信，回收、重启时重新核验。
- 核验失败时，`retire` 的输出列出请求的路径（`requested`）、实际目标（`resolved`）、预期目标（`expectedTarget`）、预期进程和代次（`expectedPid` / `expectedGeneration`）、实际代次（`observedGeneration`），以及监听是否核验通过（`listenerVerified`），方便判断是不是误判。
- 回收后删掉 nxbridge 自己 socket 目录里的入口，包括早已失效的链接（用 `lstat` 识别，不跟随链接）。Codex 共享目录里的 socket 和 `.lock` 由 Codex 退出时自己清理；nxbridge 证明不了安全时不删，免得打乱正在启动的 Codex。
- `doctor --json` / `status --json` 的 `retirements` 每次按当前进程代次重新判断（交互终端直接运行 `nxbridge doctor` 会先展示汇总结论）。`state` 有四种取值：
  - `alive`：进程还在；
  - `dead`：进程已退出；
  - `unknown`：无法确认；
  - `record-only`：没有已登记的可核验进程，仅剩未结算记录（不代表已证明进程不存在）。

  `currentReason` 是当前原因，`processes` 列出进程号、启动时间和状态，旧的失败原因放在 `lastFailure`。只读诊断不执行回收。
- 后台 Claude 的启动从没确认提交、也拿不到进程标识时，立即停止自动释放重试，保留记录供核对，可以用 `retire` 或恢复命令显式处理；之后登记上的进程照常核验。
- 退役（离开房间或解除配对后回收）连续 3 次没能确认停下时，之后只核对、不提交停止：每 10 分钟核对一次相关进程是否都已退出，确认退出后自动结清记录，不需要用户运行 `nxbridge retire`（需要时仍可用它立即重新核验）。
- 重新拉起只要求是 nxbridge 启动的、没有接手租约、且该会话没有被其他存活成员加载。

**状态与关闭**

- 状态见 `status` 的 `partner.recovery`（`recovering` / `blocked` / `exhausted` / `unknown` / `ready`，`ready` 在稳定期内可见，`adopted` 表示接回了用户窗口）和 Claude 状态栏。
- 不想自动恢复时，`nxbridge off` 对应一侧或解除配对。

**后台 Gemini**

`agy` 打开会话失败或这一轮失败时，在后台按原因自动重试：需要登录时按 30 秒、1、2、5 分钟递增（`agy` 明确提示要登录时按 1、5、15 分钟）；额度用完约 2 分钟一次，服务给出恢复时间时按该时间；打开会话时花费上限已满每 15 分钟一次；其他服务端故障（含找不到 `agy`）按 1、5、15 分钟；会话冲突、上一次结果还不明这类情况每 5 分钟重查；其余错误从 5 秒起倍增，最长 2 分钟。同一个登录问题持续 5 分钟，状态才显示登录指引，之后仍在后台继续重试，登录好后自动继续，不需要关闭再开启这个成员。模型不存在、权限被拒、花费上限在这一轮中途用完，或这一轮已部分执行后失败（登录问题除外）时不自动重试，状态里写明原因。恢复后只接着投递新排队的工作，之前投递结果不明的消息不重放。`nxbridge retire` 不适用于 Gemini（由房间生命周期管理，返回 `runtime_room_managed`）。

### 搭档会话被删除（仅旧式两方配对）

- 判定：只认宿主原生给出的历史位置（Claude hook 的 `transcript_path`、Codex 的 rollout 路径），第一次观测到真实文件后，按“成员 + 会话 + 原配置目录”记下凭据。之后要同时满足三条才判为已删除：原配置目录可访问、记下的文件确实不在了、没有进程还在用这个会话。Codex 还要排除归档、压缩、正在关闭、刚建未写入等情况；收到原生 `thread/deleted` 事件也算已删除。权限或读写错误、整个存储不可用、历史被搬走或换了路径，都按未知处理。不会为了检测去恢复或新建会话。历史可能被改名搬到同一存储的任意位置，要证明“确实不在”只能读内容核对；存储里只要有一个读不出会话 ID 的记录（空文件、压缩副本、开头没有会话行），整个存储就判不出删除，按未知处理。这是有意的保守取舍，网络文件系统上的属性缓存也可能让判断滞后。有其他会话正在写入的存储里，完整核对经常被打断，会退避重试（最长 5 分钟），所以删除可能要过一阵才被确认。状态查询只读已有结果；打开或刷新搭档选择、执行恢复命令时会先重新核对，历史搬到新位置后在这些时候就能显示为可以恢复。
- 处理：原配对归档，历史保留，只停用被删的那一侧；解除记录只留在存活的一侧。同一个会话的原生记录重新出现时（比如被挪回原处），恢复前重新核验后可以用恢复命令接回原配对；记录不在期间，原搭档不出现在候选里。未完成的消息按原状态结清，结果不明的保持不明，不重放；原有的提问取消。
- 存活的一侧：有可用界面或状态未知时，提醒并给出搭档选择（新建、选择、取消、解除），不靠超时替用户决定。只有存活一侧是 nxbridge 自己在后台启动、仍在运行、并有原生归属证明（且不在前台或交接中）时，才算无人值守；窗口已关闭、进程已退出或经 SDK 的界面（桌面端、VS Code）都按未知处理，不自动新建。无人值守时每次丢失只新建一个搭档，重启后沿用同一个待建成员；用户关闭了 nxbridge、暂停了协作、拒绝过自动新建或已经解除配对时，不新建。新建失败会记录原因，并有限次退避重试。如果新建请求已经发出、但还没确认新会话的身份就超时或中断，结果按“不明”记录并显示原因，不再自动发第二次新建；等新会话通过可信的原生登记确认身份后，沿用这个会话继续。目前不会主动去找可能已经建出来的会话；新建请求刚发出后台就崩溃时，Codex 那边建出的线程不会被自动认领，配对会一直停在“待确认”，需要用户解除配对或另选搭档。确认身份之后的启动重试仍沿用同一个待建成员和会话。
- 新搭档：全新身份，拿到原配对 ID、CURRENT 路径（如果有）、有上限的最近往来快照和未结消息编号，并注明来源；不假装旧消息已经送达，也不自动重放任务。

### T3 对话收起或归档后自动解除

可选功能，`collaboration.t3_auto_unpair = true` 时启用，默认关闭；关闭时不调用 T3，也不改变任何行为。

- 识别：只认宿主进程自己带的 T3 标记（`T3CODE_THREAD_ID` 等），经原生登记绑定到这个窗口成员并随会话记录保存，窗口退出后仍保留，所以对话归档时窗口早已关掉也能处理。Codex 只在它自己的前台进程带着 T3 标记时才算，不按会话 ID 或项目名推测。只覆盖标准 `.t3` 数据目录；显式指定了其他 `T3CODE_HOME` 的跳过，避免查到另一个 T3 实例。
- 查询：协调器约每 30 分钟用标准位置的 T3 命令行（macOS / Linux `~/.t3/bin/t3`，Windows `%USERPROFILE%\.t3\bin\t3.cmd`）逐个执行 `t3 thread show <对话ID> --json --messages 0`，带超时。不使用登记时带来的程序路径。这条命令只读取对话状态，不修改对话或 T3 设置（T3 命令行内部会临时签发并随即撤销一个本机认证会话）。返回的 `thread.threadId` 必须与查询的对话一致，`archived`、`settled` 必须都是布尔值，其中一个为 `true` 才算收起或归档。T3 子任务对话（`relationshipToParent` 为 `subagent`）收起后上级还会接着发消息，所以只认 `archived`。命令不存在、超时、报错（包括对话已删除时的“no longer available”）、字段缺失或类型不对，一律不处理，下次再查。
- 范围：旧的两方配对和活动房间都检查，房间里由 T3 打开的用户窗口成员是 Claude 还是 Codex 都算。同一次检查里可以处理多个已收起或归档的用户窗口成员。
- 查询 T3 前先核对空闲状态，返回后在配对变更锁内复核。查询期间成员、会话或原生登记有变化时，等下一次检查。
- 配对和房间通常都要求所有成员已启用，没有进行中的一轮、重启、交接或转移，也没有未投递、暂扣或结果不明的消息、没答完的提问或欠着的回复。用户窗口里还有确认表单，或后台 Claude 更换还在等确认或处理中，也要等下一次检查。已失败的更换记录不影响判断。nxbridge 启动的后台进程断开连接后仍在运行，也按忙碌处理。
- 房间和成员都不能暂停。被打断后即使关了窗口，暂停仍然有效。推迟投递的消息和未处理的请求也会阻止自动退出。只供这个 T3 窗口旁观的副本可以例外，前提是副本仍为已接受、从未尝试投递，既没有点名或要求回复，也不属于用户转达或明确群发。离开或归档时这些副本按原规则作废，消息历史保留。
- 房间里已转为历史记录的结果不明投递不会阻止退出，即使 T3 窗口仍在线。旧连接关闭后仍在等回执的投递继续阻止退出，直到收到回执或等满 30 秒转为结果不明。
- 仅当房间里对应的 T3 对话已经收起或归档，且这个用户窗口已离线时，另有以下例外。窗口在查询期间重新上线就不再适用，旧的两方配对也不适用。
  - 已尝试投递但结果不明的消息不再阻止退出，也不会重发。消息已排进这个 Claude 窗口的原生队列时，要按该次投递的登记记录确认当时接收消息的进程已退出。进程仍在或无法核实时继续等待。
  - 如果 nxbridge 托管的后台 Gemini 已单独停用或通过宿主配置停用，忽略它自己的待收消息和它欠的回复。它仍在处理任务或进程仍在运行时继续等待。
  - 用户自己开的成员被停用、还有待答提问、其他成员欠着回复，或发给已启用成员的点名任务还没提交投递时，都继续保留房间。发给这个离线窗口的点名任务也一样。
- 配对：按手动 `unpair` 处理：消息按原规则结清，nxbridge 自己启动的后台搭档停止并回收，用户自己的窗口只解除配对、不关闭。原来两侧的窗口各收到一条不唤醒的配对变更提醒，写明是因为哪一侧的 T3 对话被收起或归档；事件记为 `pair.t3_auto_unpaired`。
- 房间：房间里还有其他用户自己的窗口成员时，这个成员按 `room leave` 离开，房间继续；它是最后一个用户窗口成员时，按 `room archive` 归档房间，nxbridge 自己启动的后台 Claude、Codex 停止并回收，后台 Gemini 随房间断开。两种情况都走房间名单变更的同一条路径（选择框作废、`room.roster` 事件、提问和组房间清理），用户窗口不关闭，会话和房间历史保留。留下的成员收到不唤醒的房间提醒，离开的 Claude、Codex 窗口收到不唤醒的变更提醒，都写明是哪个宿主、哪个窗口的对话被收起还是归档；事件记为 `room.t3_auto_unpaired`，带 `leave` 或 `archive`。
- 状态输出不新增文字。
- 不自动重新加入：对话之后被取消收起、继续使用时，按不在房间里的窗口处理，下次发信时自动新建后台成员。想接回之前的后台成员，要在发信前打开选择框。

### 接手是临时租约

`nxbridge open` 不会把成员改为用户所有，接手期间仍由 nxbridge 托管，只另记一个临时租约。

- 原生接入核验成功前不算接手。
- 接入失败或接手的 TUI 退出时，都走同一个返还流程：CLI 正常结束时直接返还，CLI 被杀时由协调器观察到后返还。
- 后台仍在运行的，直接恢复正常投递；已退出的，进入上面的自动恢复。
- 接手期间，同一 App Server 上的投递照常。

**Gemini（`agy`）的接手与前后台移交：**

- `nxbridge open agy [--interrupt]`（`agy` 也可写 `gemini`）：只适用于已有原会话的后台 Gemini。核验房间归属后先干净关闭后台 ACP（正忙时须带 `--interrupt` 中断当前一轮），登记临时接手租约并以 `agy --conversation <会话 ID>` 打开前台窗口；打开失败或窗口退出后自动交还后台。
- `nxbridge adopt agy` / `nxbridge release agy`：房间内 Gemini 的长期移交（不适用于两人配对）。`adopt agy` 将用户前台会话交给后台，窗口仍开着时先记录意向、等其确认退出再接管；`release agy` 等待后台当前一轮结束并确认退出后，启动或保留前台 `agy` 窗口，之后后台不再自动拉起，再次以 `agy --conversation <会话 ID>` 打开同一会话在原进程确认退出后仍接回原成员。

### 会话在窗口与后台之间转移

一个 Codex 会话可以在你自己的窗口（ChatGPT 应用 / daemon、`--no-daemon`、`nxbridge codex`）和 nxbridge 后台托管之间来回转，始终是同一个会话 ID、同一个成员、同一组配对，上下文、消息编号和回复关联都不变。

**每组配对记一个托管归属**

- 后台：会话本来就是 nxbridge 在后台开的，或者你明确选过“转到后台”（`adopt`、或选择框里的“在后台继续原会话”）。之后窗口关掉，自动在后台按原会话继续，不再问。
- 你的窗口：会话本来是你自己开的，或者你明确选过 `release`。窗口关掉后配对保留、消息留着，不会自动拉到后台。
- `nxbridge open codex` 是临时接手，不改归属：关掉窗口就交还后台。
- 接手前若后台 Codex 空闲（或被你打断后暂停）、已在磁盘上信任新版 hooks 但进程还在用旧的信任状态，先按原会话重启它（会话 ID、历史和设置都保留，显示“先按原会话重启后台 Codex，加载新的 hooks 信任（会话和历史保留）…”），再连上窗口。被你打断而暂停的会话重启后仍保持暂停，排队的消息不会因此开始投递。只对 nxbridge 自己的后台、且确实是“需要重启”时这样做；其他原因的暂停（例如上次重启没完成）不自动重启；它正在忙、等审批、有子代理在跑，或者还没开始停进程就被拒绝时，照常直接连上；重启已经开始却没完成时先暂停投递并写明原因，不会退回去连旧进程。
- 临时接手期间（`nxbridge open codex`，或用 `codex resume` 连到正在后台运行的会话），成员的消息照常经 nxbridge 原有的订阅送进这个会话，空闲时照常叫醒，规则和你自己的 Codex 窗口一样（忙时等它下次调用工具或这一轮结束）；启动、停止、回收、重启、改模型设置这类操作一律暂停，等接手的窗口全部关掉才恢复。同一会话开了几个接手窗口时，任何一个还开着（或状态不明）都不算交还。
- 接手窗口开着时协调器重启或更新：先核实这个窗口确实是 nxbridge 打开的、而且还开着，再只用一次不改设置的原生订阅请求接回同一个会话，不启动新进程、不发新输入，接回后接着投递；核实不了就先不投递，并在状态里写明原因。你在接手窗口里改的设置会留在这个会话里，接回后照此继续；模型、推理强度和服务档位要会话记录里确实记着这次改动才沿用。
- 接手窗口里改了权限（审批方式、审批人、沙箱权限）：打开接手窗口前，nxbridge 先记下会话当时实际生效的权限；接手窗口全部关掉后，和关窗时的权限逐项比较。有改动时，把改了什么告诉房间里的其他成员（两方配对时即另一方），由与你对话的那位成员在平常的回复里顺带问你一次：保留新设置，还是改回原来的。它不会为此停下手头的工作等你回答，你不回答也不会再追问。提醒还没送到时对方清空了对话或者配对换了，会再提醒一次新的对方。
  - 关窗时就判断能不能改回：窗口里还换了项目目录或工作区范围，或者原来的权限定义没法原样写回（例如继承来的定义）时，提醒里直接说明没法自动改回，要改回得在 Codex 里自己设置。
  - 你回答之前按保留处理：新设置照常生效，消息投递、之后的重启和更新都照常进行，重启时沿用新设置。
  - 选改回：等后台空闲时直接把会话设置改回原样并核对，不重启、不打断正在做的一轮，结果会告诉 AI。一时连不上之类的临时问题，保持排队、之后自动再试。窗口关掉后权限或会话范围又变了、原来的权限定义后来改过、或暂时核对不了当前设置时，这次不会写入改动，并写明原因；暂时核对不了的，之后可以再让 AI 改回。改回请求发出后暂时连不上后台、没能确认是否生效时，会明确说“没能确认”，连上后自动重新核对设置，不会重发改回请求，结果不同会补报；核对到的是另一套设置时照实说明。核对清之前发给它的消息先暂缓，但不会因此拦下让它重新连上的重启或恢复；主动核对 3 次后，转为每 5 分钟只读核对一次并参考会话里的其他证据，核对不清时消息继续暂缓；这时状态里也给出 `nxbridge open codex --member <成员ID>`，运行它会立即再核对一次（不重发改回请求；会话记录读不了、后台还连不上或正忙时可能仍核对不了，会写明原因）。
  - 还没回答又打开了接手窗口：以最早记下的原设置为准，窗口再关掉时重新比较；改动和上次一样就不再问，已经改回原样就不再提示。
  - 打开窗口前没能确认当时的权限时，窗口照常能用，但关窗后不会提示，也没有改回可选。这种没记录下来的改动，之后 nxbridge 按原设置重启这个会话时，权限、沙箱、审批、协作模式这类设置还要和原设置一致，对不上就先不投递，并写明原因和处理办法。
  - 目前只针对后台 Codex。
- 只读到会话 ID 不算同意：nxbridge 不会因为看到同一会话就把你的窗口接到后台。
- nxbridge 自己的后台暂时和协调器断了连接（还没重新接上，或在等原会话释放后接回）不算窗口关闭：状态仍是后台，发给它的消息保存着、标为尚未送达，接上后送达；不显示“窗口已关闭”，也不弹出下面的选择框。

**窗口关了、归属是你的窗口时**

房间和配对都不结束，发给它的消息保存下来。在房间里，状态只显示“正在等待原窗口重新打开”；重新打开原会话后送达，也可以在独立终端运行 `nxbridge adopt codex` 让它在后台继续。

在旧式两方配对里，下次发信时选择框提供以下选项：

- 在后台继续原会话：同时记为后台归属，以后关窗也自动转后台。
- 等我重新打开窗口：用任意方式重新打开这个会话后送达，之后发信不再弹选择框。
- 关掉选择框只是这次不选：消息留着，下次发信再问。
- 新建后台 Codex：新开一个，看不到原会话的上下文；没送到的消息按换绑规则作废，可由 AI 重发。
- 解除配对。

**转到后台（`nxbridge adopt codex`）**

持有者核验只覆盖本安装已登记的窗口和后台；没有加载 nxbridge 插件或使用其他配置目录的进程不在观察范围内。

- 不带参数时作用于本组配对的 Codex 会话；`--session <会话ID>` 可指定任意会话，只有一组历史配对用过这个会话时自动接回那组配对，多组时让你选。
- 要在独立的交互式终端（Terminal.app、Windows Terminal 等）里运行；在非交互环境运行会报 `user_terminal_required`，并提示改用系统终端，或在 Claude 发信后出现的选择里选“后台继续原会话”。
- 会话还开在你的窗口里时，先记下“后台”归属，等窗口确认关掉后再转；占用者无法确认（例如看不到的私有 App Server）时拒绝，并点名是哪个进程。不会替你关窗口。
- 有待批准的操作或没收尾的任务时先不转，状态里说明要做的一步。
- 转时只启动属于这个成员的专用 App Server，用 `thread/resume` 打开原会话，不改会话名、模型和推理强度；权限按上面“后台成员自动恢复”的规则原样恢复，核对一致前不投递。
- 原权限读不到时，后台先不给文件和网络权限、操作都要审批；只读到一部分时，读到的部分照原样，其余按最严格处理；某条规则没法原样套用时换成更严格的写法。这些情况都会在结果和状态栏里写明，要放宽请按 Codex 正常方式设置。
- 中途协调器重启时，重启后重新核验再继续，不会跳过权限核对直接投递。

**长期交给自己的窗口（`nxbridge release codex`）**

- 先记下“你的窗口”归属，等后台空闲（不强行中断）、确认后台进程已经退出，才告诉你可以打开，避免 Codex 提示“会话已在别处打开”。
- 之后后台不再自动恢复，协调器重启也不会；你用任意方式打开这个会话，就接回原成员、原配对。
- 已经在 `open` 的临时窗口里时，`release` 直接把它改成长期，不用关掉重开。
- 有待批准的操作时先不停：用 `nxbridge open codex` 打开原会话处理后再 release。

**打开方式与唤醒**

- 普通包装窗口使用官方原生运行方式；明确指定会话 ID，且它已加载在自有后台时，才接入那个后台。已加载的后台成员按临时接手处理，不会再起一份竞争的运行时。
- 用户会话在 nxbridge 运行时里时，协调器只在有事要做时订阅这个线程：本轮任务、待批准或待回答、排队中的唤醒或投递。空闲后在下一轮服务循环（约 5 秒）退订；只观察时用 `thread/read`，不为观察而 `thread/resume`。按线程串行处理订阅、投递和唤醒，避免在读取和提交之间退订。
- nxbridge 启动的运行时一律带 `thread_unload_delay_secs=0`（不改用户配置），最后一个订阅退出后立即卸载线程、释放写入锁，`codex.cmd`、ChatGPT 应用等随即可以打开同一会话。释放不依赖包装的退出清理，直接关掉终端窗口也一样；包装退出时会额外清扫本端点上空闲的用户订阅，只清理空闲的，不把仍开着的其他 TUI 线程标成离线。
- 退订检查按线程在后台各自进行并去重，不阻塞服务循环的其他阶段。
- nxbridge 启动的运行时在运行时记录里标明卸载延迟为 0。在这类运行时上，nxbridge 退订后线程仍未卸载，就说明还有别的客户端订阅，窗口保持在线。
- 用户窗口能否被主动唤醒取决于打开方式：daemon 窗口只拉不推，用户亲手选择且核验到活着的终端时除外（有限唤醒，见下文）；只拉不推时要在窗口里有操作才会取消息，用户可以输入 `nxbridge pickup` 专门取件；状态和发信结果会写明。需要随时被叫醒时交给后台。

**同一会话被手动 resume**

用户在自己的窗口里打开托管会话时，登记为观察成员，不夺取所有权。

- 托管副本已确认退出、同一配置目录、只有这一个候选时，直接接回原成员：同一配对，消息编号和回复关联不变。归属是后台的，这是临时接手租约：用户窗口退出后交还后台，需要时由自动恢复重新拉起。
- 托管副本仍在运行时，先停止向托管副本投递、退订 nxbridge 自己的线程，再由用户选择，避免同一会话两处运行。
- 其他情况由用户选择。nxbridge 自己重新拉起的后台进程不会被当成用户窗口；后台 Codex 自己开的子代理线程也不算这个会话在别处打开，不会因此停止投递。

这几种情况都不会隐式新建后台成员。同一会话里没提交过的消息继续投递；只有目标会话真的变了，才作废并说明。新建后台 Claude 前，先只读检查项目信任等确定性前提（项目目录本身没有信任记录时，按真实路径沿用最近一级有记录的上级目录；明确拒绝的照样算不信任），不满足时不建立配对，草稿保留。

## Codex 共用后台服务（daemon）

Codex 0.166 默认开启 `daemon_auto_start`，所有平台都一样：不带参数运行 `codex` 时，会话、hooks 和 MCP 都在用户的共用 daemon 里运行，TUI 只连到它。

以下情况仍在 TUI 进程内运行（embedded）：提权 Windows、WSL 的 `CODEX_HOME` 位于 DrvFS/9p、`--no-daemon`、`--profile`、`-c` 覆盖非功能开关配置等。包装窗口和 `nxbridge codex` 默认按这些原生规则运行，保留原生更新提示；nxbridge 自有后台才关闭启动时的更新检查。

### 身份

- daemon 窗口按 Codex 配置目录 + daemon 本次运行的代次 + 原生线程 ID 登记，从不把 daemon 或 MCP 进程号当成窗口。
- 官方接口无法给出 TUI 与线程的对应关系，所以 daemon 下配对跟线程走。
- 隐式创建后台成员之前，先只读查询 daemon 上已加载的交互式根线程，同目录的会按现有配对规则成为候选。

### 投递：只拉不推

对 daemon 线程只拉不推：不调用 `queue/add`、不 `thread/resume`、不开新的 turn、不长期订阅。

- 原因是官方 daemon 会自行消费输入队列，即使没有窗口在看也会开新的 turn，订阅还会阻止线程按时卸载。
- 消息持久保留，等线程自己在原生 hook 或 `receive_messages` 时取走，忙碌和空闲都一样。
- `--no-daemon` 保留原有的主动唤醒和窗口连续性。

**例外：有限唤醒（`delivery_mode: daemon-direct`）**

适用条件（同时满足）：

- 仅限用户亲手在选择框、配对码或终端里选定的配对（历史配对和自动配对不算）；
- 线程当前已加载且空闲；
- 经核验有同一 `CODEX_HOME`、走共用 daemon 的 Codex TUI 进程在运行（各平台做法见下文“平台范围”）。

满足时用与专用投递相同的 `thread/inject_items` 工具调用/结果对 + 空输入 `turn/start` 唤醒，不 resume、不订阅，回执仍按 rollout 严格解析，确认前保持 queued、未读。

剩余风险：已加载线程列表和 `canAcceptDirectInput` 都证明不了有 TUI 在看（关闭的窗口在卸载前仍可接收输入，空 turn 照样会跑）。所以用户关了所选窗口但同一配置目录还开着别的 Codex 窗口、线程尚未卸载时，可能有一轮无人观看地运行，结果留在该会话历史，回复照常送回 Claude；需要审批时停在等待审批，不会自动批准，状态显示需要人工处理并点名会话。

平台范围：三个平台都只认走共用 daemon 的交互式 TUI，排除 `--no-daemon`、显式 `--remote`、`exec` / `review` / `login` / `mcp` / `app-server` 等非交互子命令；直接带初始提示词启动的 `codex <提示词>` 算 TUI。

- Linux / WSL：读 /proc：程序名、参数、进程环境里的 `CODEX_HOME`（相对路径按进程当前目录解析），标准输入输出是终端，核验前后启动代次不变。
- Windows：由原生身份助手读取进程自己的 `CODEX_HOME`（从进程环境块读取，相对路径按进程当前目录解析），并核验标准输入和输出确实是控制台（`\Device\ConDrv`），重定向到管道或文件的不算；查询期间持有同一代次的进程句柄，不附着控制台。已在隔离的 Codex 0.166 上实测核验通过，经共用 daemon 实际唤醒还没有在 Windows 上实测。
- macOS：只对候选进程和 daemon 进程运行 `ps` 和 `lsof`，不做全局扫描，也不读进程环境：标准输入输出是终端，并且它有一个 unix socket 连到这个配置目录的 daemon 监听地址（先解析成真实路径再比较），核验前后启动代次不变。已在真机上验证通过（macOS 27.0、Codex 0.167.1 / 0.167.2）：空闲窗口 8 秒内被唤醒，daemon 自动升级、终端重连后同样能唤醒；关掉的窗口、`/new` 后、`--no-daemon` 窗口都不唤醒。

核验粒度和 Linux 一样：证明的是“这个配置目录有一个活着的终端连在 daemon 上”，不是“这个窗口此刻正显示这个会话”。展示用的核验结果缓存 1 秒，真正写入和续跑前都重新核验。

**取件口令：** 只拉不推时，用户在 Codex 输入框里提交 `nxbridge pickup` 或 `nxbridge 收信`，`UserPromptSubmit` hook 会附上一段说明：这只是取件触发，不代表回答了选择、任务或批准任何操作，同时附上正常的取件提示。宿主不允许 hook 替换用户输入，所以这句话仍会留在 Codex 的对话历史里。

**窗口已经关了时：** 状态和发信结果带上 `delivery_wait.resume_command`（`codex resume <会话ID>`），提示先在原项目目录的终端重新打开同一会话，再取件。`open_command` 只用于 nxbridge 自有的后台。重新打开后，只要是同一组明确选过的配对、同一个会话，窗口空闲、刚核验到活着的终端，绑定和端点也没变，就直接送入，不用再输入取件口令。`/new` 和换到别的会话不继承这份授权。

**等待取件时的状态**

- 不满足条件时，等待取件期间发送结果为 `waiting_native_input`（空闲）/ `waiting_native_interaction`（忙），`delivery_state` 仍是 accepted。
- 状态和 Claude 状态栏带 `delivery_wait` 点名目标窗口与待取条数，明确未送达；选择框候选标注 `daemon-pull`。
- `contract_inactive` 对 daemon 线程只建议在原窗口有一次原生交互，不建议重开或重启。

### `/new` 与 fork

daemon 下 `/new` 不会卸载原线程，所以有限唤醒另加一道保守门槛：

- 每次唤醒前和每次配对变更时都只读扫描已加载线程。同一配置目录、同一项目里出现比已选线程更新的交互式根线程（`/new` 后、新对话还没输入时就能看到），或者原生 SessionStart / 真实用户输入落在别的根线程上，就把已选线程视为可能已被取代。
- 此时暂停对它的唤醒，`delivery_wait.state` 为 `context_changing`，点名原会话并建议在要用的对话里输入 `nxbridge room`（兼容 `nxbridge pair`）；消息保留，不自动转给新线程，也不自动改配对。
- 用户在原线程亲手输入一次，或重新明确选择后才恢复唤醒。
- 代价是同一项目里另开一个 Codex 窗口也可能让原线程暂时只拉不推。子代理线程和其他项目不计入。

配对何时结束、何时继承：

- 原线程收到官方结束或卸载信号后，配对不结束：成员标为窗口已关闭，消息保留，按上面“会话在窗口与后台之间转移”处理，不自动转给新线程；新线程是普通候选。没开始过对话（没有会话 ID）的窗口退出时仍解除配对。
- fork 只在有明确的 fork 来源、父线程已正式结束、且恰好只有一个符合条件的后继时才继承配对；父线程还在时，不会被 fork 抢走配对。

### 权限分类

MCP、hook、专用 App Server、共享 daemon 共用一个 Codex 分类器，只认属于当前运行时（同线程、同代次）的证据：

| 证据 | 类别 |
|---|---|
| read-only / workspace-write（含 approval=never）、on-request / untrusted、原生报告 `auto_review_enabled=true` 或实际运行策略的 `approvalsReviewer` 为 `auto_review` | prompting |
| danger-full-access + never 且没有有效自动审查 | bypass |
| 只有 `_meta` 的 danger-full-access（不带 approval_policy），或只有 `approvals_reviewer` 配置值 | unknown，不从沙箱猜测 |

### 非全部放行模式

- unknown 类别在写入原生 inbox 前不拒发，省略 `from-mode` 交给 Claude 原生准入（prompting 接收方照常进入上下文，bypass 接收方会暂扣并经 held 回执报告）。
- 确有阻碍时 actor status、send 结果、选择候选带 `permission_guidance`（`class_mismatch` / `sender_unknown` / `held` / `refused`，含双方权限类别），Mod 据此给出一步操作，不写用户设置。
- `delivery_wait` 覆盖任何 Codex 等待人工和尚无线程的新窗口：`reason` 为 `native_approval` / `native_input` / `awaiting_first_prompt` / `native_context_changed`；nxbridge 自有的存活后台 Codex 另带 `open_command`。
- 不带选择参数的 `nxbridge open codex` 只在当前项目里自有、等待人工的 Codex 中选：唯一时直接打开原会话，可看到原样的待处理审批并由用户在原生表单作答（同 turn，不中断、不重跑）；多个时按名称编号选择。
- `native_issue`（`tool_failed` / `approval_denied` / `sandbox_denied`，只带有界元数据）是观察到的工具事实，不代表任务结论。
- 审批结束后，只有经核验属于当前轮次、对应请求或工具的完成事件才解除等待人工。
- 纯 MCP 交互（没有 Mod）时立即提示原生 `/reload-plugins`。

### nxbridge 自有后台 Codex 的启动权限

nxbridge 新启动的后台 Codex 不需要人批准，同时权限类别跟发起这次组房间或加成员的窗口一致（两方配对时即 Claude）：发起窗口为 bypass 类时用 danger-full-access + never；发起窗口为 prompting 类时用 on-request + `approvalsReviewer: auto_review`（由 Codex 的审查模型代替人批准提权，类别仍是 prompting）。只用启动参数，不写 `~/.codex/config.toml`；第一轮之前核对原生实际生效的策略并持久化，之后恢复、重启沿用这份记录；审查方式被拒或被忽略时，只在开始任何工作之前改用 full access。用户窗口、接手或交还过的会话、已在运行的会话不受影响。

### nxbridge 自有后台 Codex 的连接

实测 0.166 的共用 daemon 会接管同一配置目录下经 Unix socket 启动的 App Server（`--no-daemon`、`-c features.daemon_auto_start=false` 都无效），后台 Codex 的生命周期因此归 daemon。

**Linux / WSL 和 Windows：** 官方 `codex app-server --help` 同时列出 `--ws-auth` 与 `--ws-token-file` 时，nxbridge 改用带令牌认证的本机回环 WebSocket 启动专用 App Server。

- 监听 `127.0.0.1` 随机端口，令牌为 32 字节随机值。
- 实测未认证连接被拒绝，已加载线程与同目录共用 daemon 互相独立，停止专用进程不影响共用 daemon 及其线程。
- 令牌文件只有当前用户可读（Linux 0600，Windows 沿用 nxbridge 私有目录权限），只经子进程环境传给 `open` 和包装启动的客户端，不出现在状态、参数和日志里，也不改用户配置。
- 没有这两个参数的旧版本仍用私有 socket。

**macOS：** 在 Mac 上验证前保持私有 socket，可能仍由共用 daemon 承载：nxbridge 不停止它，掉线后照常按原会话重新连接或拉起。验证步骤见安装包里的 `tools/macos-validation.md`（只读、不调用模型）。

已在运行的后台进程沿用原连接，下次重新拉起时才切换。

**订阅与卸载：** nxbridge 对自己启动的后台 Codex 会话一直保持自己的原生订阅，空闲时也不退订（用户窗口才按需订阅，见“打开方式与唤醒”），所以连着的时候 Codex 不会因为空闲把这个会话卸载。只有这条连接断了（例如协调器重启时没能交接），卸载计时才开始，时长按这个运行时启动时的卸载延迟；已经卸载的空闲会话等来信时再按原会话、原设置接回。更新交接期间，旧协调器在交接时限内保持原有订阅，直到新协调器确认接手（见“更新”）。协调器每次启动（普通重启也一样）后，这样的会话如果上一轮已经做完，要先核对上它最近一轮的记录，才恢复自动完成提醒；收发消息不受影响（见“更新”里的协调器交接）。

### 归属

daemon 永远归用户，nxbridge 不停止、不重启、不更新它；`restart codex`、`recover codex` 不作用于 daemon 线程，中断和重开需要在原窗口操作。

## 配置与状态

### 配置文件

nxbridge 的配置放在私有目录（默认 `~/.nxbridge`，可用 `NXBRIDGE_HOME` 指定）里的两个 TOML 文件中。

- `NXBRIDGE_HOME` 是唯一会影响配置的环境变量，其他设置都不读环境变量，避免“到底继承了谁的环境”这类问题。
- 三种 CLI 仍然遵守各自的环境变量（`CODEX_HOME`、`CLAUDE_CONFIG_DIR`，以及 `agy` 自身的登录和凭据环境如 `GEMINI_API_KEY`）。

| 文件 | 谁来写 | 说明 |
|---|---|---|
| `config.toml` | 只有你手写 | nxbridge 永远不改它；注释、顺序、BOM、换行符都原样保留 |
| `config.managed.toml` | `setup` 和 `nxbridge config` | 程序生成，格式会被重写，不要手改 |

优先级：默认值 < `config.managed.toml` < `config.toml`。

示例 `config.toml`：

```toml
schema_version = 1

[hosts.claude]
command = ['my-wrapper', 'launch', 'claude']   # 后台 Claude 也走这个 wrapper

[questions]
timeout_ms = 600000

[retention]
max_references = 1024
```

### 主要配置项

| 键 | 说明 | 类别 |
|---|---|---|
| `questions.timeout_ms` | 成员问题从创建到结束的等待时间，默认十分钟 | 普通 |
| `retention.maintenance_interval_ms` | 协调器多久做一次清理维护，默认 300000（5 分钟） | 敏感 |
| `retention.event_max_age_ms` | 事件记录保留多久，后台 Codex 的运行日志也按它清理，默认 604800000（7 天） | 敏感 |
| `retention.max_events` | 最多保留多少条事件记录，默认 10000 | 敏感 |
| `retention.history_max_age_ms` | 已结束的消息、问题和已解除配对的记录保留多久，默认 604800000（7 天）；未完成的消息及其祖先链一直保留 | 敏感 |
| `retention.max_messages` | 已结束的消息最多保留多少条，默认 2000 | 敏感 |
| `retention.max_questions` | 已结束的成员问题最多保留多少个，默认 1000 | 敏感 |
| `retention.max_archived_pairs` | 已解除的配对记录最多保留多少个，默认 100 | 敏感 |
| `retention.reference_max_age_ms` | 引用快照和取件缓存保留多久，默认 604800000（7 天） | 敏感 |
| `retention.max_references` | 引用快照和取件缓存合计最多多少份，默认 1024 | 敏感 |
| `retention.max_reference_bytes` | 引用快照和取件缓存合计最多多大，默认 134217728（128 MiB） | 敏感 |
| `retention.peer_max_idle_ms` | 长时间没有活动、也没有配对或消息用到的成员记录，闲置多久后清理，默认 604800000（7 天） | 敏感 |
| `retention.log_max_bytes` | 协调器和后台 Codex 的日志每份超过多大就轮换，默认 8388608（8 MiB）；超过 64 MiB 按 64 MiB 计 | 敏感 |
| `retention.log_backups` | 这些日志轮换后保留几份旧的，0～10，默认 2；0 不保留旧日志 | 敏感 |
| `collaboration.context_tip_tokens` | 房间和旧式两方配对长上下文提醒的 token 档位，最多 16 个严格递增的正整数，默认 `[400000, 600000, 850000]`；设为空数组 `[]` 关闭长上下文提醒 | 普通 |
| `collaboration.passive_wake_minutes` | 房间旁观成员兜底唤醒的最长未读等待分钟数，默认 30 | 敏感 |
| `collaboration.passive_wake_messages` | 房间旁观成员兜底唤醒的未读条数阈值，默认 7 | 敏感 |
| `collaboration.implicit` | 设为 `never` 时，首次发信不组房间、不发消息，提示用户手动选择。手动组房间和加成员时，即使没有候选也要用户明确选择新建。旧配对关闭自动创建后台搭档 | 敏感 |
| `hosts.{claude,codex,agy}.enabled` | 默认 `true`。设为 `false` 时组房间和加成员不再算这个宿主，已有的这类成员也停用，见“按成员关闭（on/off）”里的“按宿主关闭” | 敏感 |
| `hosts.agy.rooms` | 与 `hosts.agy.enabled` 作用相同；两者都设置时以 `hosts.agy.enabled` 为准 | 敏感 |
| `collaboration.compatibility_wake` | `strict` 不通过 user turn 唤醒 embedded 会话 | 敏感 |
| `collaboration.subagent_send` | `deny` 要求所有外部通信由主会话完成；Codex 子代理不论此项都不能对外通信 | 敏感 |
| `collaboration.t3_auto_unpair` | 默认 `false`。设为 `true` 时，配对或房间里由 T3 Code 打开的用户窗口对应的 T3 对话被收起或归档，且所有成员都空闲时自动处理：配对解除；房间里还有其他用户窗口时这个窗口离开，否则房间归档。见“T3 对话收起或归档后自动解除” | 敏感 |
| `collaboration.completion_wake_limit` | 每次符合条件的用户输入后，房间成员共用的欠回复额外唤醒次数，或旧式两方配对中“后台做完一轮”的自动提醒次数。默认 4，0 关闭。Claude SDK 输入不补充 | 敏感 |
| `hosts.{claude,codex,agy}.command / binary` | 启动命令（字符串数组，第一项是程序，后面是调用时带的前缀参数，启动会话时优先于 `binary`；`agy` 的插件、登录和版本检查以及 nxbridge 核对、回收它自己启动的后台 Claude 时只用核验过的原生程序，`command` 是 wrapper 时用 `binary` 指明它）、程序完整路径 | 敏感 |
| `hosts.{claude,codex,agy}.args` | 只在启动后台会话时追加的参数，最多 64 个；不能包含 nxbridge 自己管理的参数；写了会报配置错误，并指出是哪一个参数 | 敏感 |
| `hosts.{claude,codex,agy}.env` | 启动时额外设置的环境变量（字符串到字符串的表，`config.toml` 里的表整张替换命令保存的表）；不能设置主目录、配置目录和 `NXBRIDGE_` 开头的变量；AI 读取时只显示变量名 | 敏感 |
| `hosts.{claude,codex}.home` | 配置目录（`CLAUDE_CONFIG_DIR` / `CODEX_HOME`），开头的 `~` 展开后须为已存在的绝对路径，保留原路径写法 | 敏感 |
| `hosts.codex.endpoint / auth_token_env` | 现有 App Server 地址；认证 token 所在的环境变量名（只存名字，不存值） | 敏感 |
| `partners.{claude,codex,agy}.model / effort` | 新建后台成员用的模型和推理强度，写明时优先于 `profile_source` 的默认值 | 敏感 |
| `partners.codex.service_tier` | 新建后台 Codex 用的服务档位：Codex 的档位名（`standard`、`fast`，或 Codex 提供的其他档位如 `ultrafast`，原样转给 Codex），写明时优先于 `profile_source` 的默认值 | 敏感 |
| `partners.{claude,codex,agy}.profile_source` | `recommended`（默认）用 nxbridge 推荐的值；`host` 遵循宿主自己的配置；`frozen` 记下下一个新建成员实际用的值，以后新建都沿用 | 敏感 |
| `hosts.claude.sdk_user_prompt` | 默认 `false`。设为 `true` 时，经 Claude SDK 提交、又不来自 Claude 桌面端或 VS Code 的主会话输入（例如 Paseo 这类自带界面的工具）也算本人输入，用于 nxbridge 的新工作阶段、解除中断、用户活动和空闲判断；这个窗口同时算用户窗口（`user_window=here`），这一轮里 Claude 的原生提问直接交给宿主显示，其他成员要问用户的问题也转到这里（本仓库与官方不同）。这些输入不补充自动提醒次数。Claude 本身照常处理这些输入，与这个设置无关。每次遇到这类输入时重新读取配置，改完从下一条输入起生效。配置确认、开关和配对仍只认原有的本人来源，被拒时提示改用系统终端的 `nxbridge` 命令。打开后，脚本或工具通过 SDK 运行的 Claude（如 `claude -p`）发出的输入也会算作本人输入 | 敏感 |

`retention.*` 的值都是正整数（`retention.log_backups` 可以为 0），时长单位是毫秒，大小单位是字节；`retention.maintenance_interval_ms` 最大 2147483647。

协作提醒的阈值 `collaboration.sync_tip_minutes`、`collaboration.idle_notice_minutes` 见“协作提醒与异常检测”。

### 命令行查看和修改

```sh
nxbridge config list
nxbridge config get retention.max_references
nxbridge config set retention.max_references 2048
nxbridge config set hosts.claude.command '["my-wrapper","launch","claude"]'
nxbridge config set hosts.claude.args '["--add-dir","/Users/me/shared-docs"]'
nxbridge config set hosts.claude.env '{"HTTPS_PROXY":"http://127.0.0.1:7890"}'
nxbridge config unset retention.max_references
```

- 数字、命令和参数数组、环境变量表用 JSON 写法，普通字符串直接写。
- `unset` 会恢复默认值，或你在 `config.toml` 里写的值。
- 某一项已经写在 `config.toml` 里时，`set` / `unset` 会拒绝修改，并告诉你它在哪个文件第几行，避免出现“改了却没生效”。
- `config list`、`status`、`doctor` 会显示每项的实际值和来源；`hosts.*.env` 只显示变量名，不显示值。
- nxbridge 正在运行时，`set` / `unset` 保存后会通知协调器立即读取新配置，不用再运行 `nxbridge reload`；协调器没在运行时会如实说明。
- 直接编辑 `config.toml`（以及 `config.managed.toml`）也一样：协调器约每秒只看一次文件属性，发现变化就重新读取，不用运行 `nxbridge reload`。文件写了一半或格式有误时，继续用上一份有效配置（协调器重启后也一样；还从没成功读取过时，只跳过出错的项，其余照常生效）。`nxbridge status` 会显示一行提示，写明文件、第几行和哪一项，同时记为 `configuration.reload.failed` 事件，`nxbridge status --json` 的 `configurationReload` 也有。改好之前，仍会采用能解析出的新限制，例如关闭某个宿主、明确关闭 `collaboration.t3_auto_unpair` 或调低自动提醒次数。`set` / `unset` 会被拒绝，改好后自动生效。
- 启动方式相关的设置只对之后的启动生效；因配置问题停下等待的后台会立即重新核验。

### 在 Claude、Codex 或前台 `agy` 里修改

Claude、Codex 和交互式前台 `agy` 提供 `config` 工具（后台 Gemini 不含 `config` 工具），可以直接让模型帮你看或改配置（前台 `agy` 仅支持查看与修改普通项，敏感项须在 Claude、Codex 窗口或独立终端修改）：

- 查看所有配置、修改普通项：模型直接完成。
- 修改敏感项：模型只能提出改动，拿到一个改动编号和具体差异，不能自己让它生效。你需要在同一个窗口里亲手完成两步：
  1. 输入 `nxbridge config pending`（Claude 里是 `/nxbridge config pending`），查看差异和一个只显示给你的确认码。
  2. 输入屏幕上给出的确认行。
- 确认保存后立即生效，并重新核验因配置问题停下的后台。在别的窗口查看时，会说明提案是在哪个窗口提出的、还剩多久。提案、查看、确认、拒绝和过期都会记事件，不记确认码。
- 确认码十分钟内有效，只能用一次。改动被新提案替换、nxbridge 重启、会话结束，或者配置文件在这期间被改过，确认码都会作废。
- 确认码不会出现在模型能读到的任何内容里，所以模型没法替你确认，也不应该替你运行这两步。
- Codex 端要求 nxbridge 的 hooks 已经在 `/hooks` 里信任过并且已加载。nxbridge 不会替你信任 hooks，也不会改审批或沙箱设置。
- 在 Claude 输入框里亲手输入 `/nxbridge config set <键名> <值>` 或 `unset`，可以直接修改，敏感项也一样，不用再确认。

### 修改来源的限制

- 命令行的 `nxbridge config set/unset` 只接受独立的交互式终端。从 Claude、Codex 或 Gemini 会话里发起（包括 `!` 命令和模型执行的命令）会被拒绝，要用上面的 `config` 工具或独立终端。
- Claude 桌面端和 VS Code 由应用代为提交用户在界面里的输入，宿主把来源标为 `sdk`。Mod 在会话画在 desktop / vscode 界面上时，把这种输入当作本人输入（配置查看和确认、`/nxbridge on`、配对码、解除中断暂停）；没有界面的 `claude -p`、子代理、成员来信、插件、Claude Code 定时任务（`/loop`、计划任务）和 Remote Control 都不行。被拒时只记来源和界面，不记参数。官方文档没有写明桌面端的来源标记，这条按宿主接口推定，还没有在桌面端实测；桌面端应用自己的计划任务如果也以 `sdk` 来源提交，会被当成本人输入，这一点同样没有实测。
- 打开 `hosts.claude.sdk_user_prompt` 以后，没有桌面端或 VS Code 界面、来源为 `sdk` 的主会话普通输入（比如 Paseo 这类第三方界面）也算本人输入，用于 nxbridge 的新工作阶段、解除中断，以及计入用户活动。这个窗口同时算用户窗口（`user_window=here`）：这一轮里 Claude 的原生提问（`AskUserQuestion`）直接交给宿主显示，不转给其他成员；成员交办的任务照旧问交办的成员。其他成员转来要问用户的问题经现有的问题转交送到这个窗口，由这里的 Claude 问用户、用 `answer_question` 回答；这个窗口不是指定答复方时，问题结果带上保存的问题，由它问用户后经 `op` 转告。会话重新开始时清除上一次的标记，下一条这类输入重新判断。Claude 本身照常处理这些输入，与这个设置无关。配置查看和确认、开关、配对码不受这个设置影响，被拒时会说明这一点，并提示改用系统终端的 `nxbridge` 命令。子代理和成员来信不论这个设置如何，都不算本人输入。
- 在 Claude 桌面端自带的终端面板里运行命令行写入也会被拒绝（它继承了 Claude 会话的环境）；用系统终端，或在 Claude 输入框里用 `/nxbridge config`。
- 这是 nxbridge 自己修改入口的防护，不是系统级隔离：完全权限模式下，模型本来就能以你的身份直接改文件。
- 敏感项的配置文件里不存放任何密钥。命令参数里常见的密钥写法会在诊断输出中隐去，但无法保证任意参数都能被识别，不要把 token 写进启动命令。

### 配置有误时

- TOML 语法或设置值有误时，报告文件名和出错位置。运行中的协调器按上面的配置恢复规则继续服务，重启后也会尝试读取上次有效设置。安装、更新及其预览在准备插件文件前检查配置，遇到这类错误停止，不覆盖配置文件。
- 不认识的键：只警告，原样保留。

### 本地保存的内容

- 消息与问题正文、nxref 展开和取件快照、子代理最终答复、压缩后补回的最近往来消息，是功能需要的明文，受 `retention.*` 约束（默认 7 天，并有数量和大小上限；未完成的消息及其祖先链会保留）。
- 健康跟踪只保存轮次、时间戳、状态、工具编号和有长度上限的错误文本。
- Codex 一轮内容的变化只用私有的 SHA-256 判断，不在内存、`status` 或事件里保留原文；事件只写白名单字段。
- 真实进展时间和状态转换仍按原值立即持久化。
- broker 与 Codex 日志在运行中也按大小轮换，已退出运行时的旧文件会被清理。
- 后台启动记录的保存方式见“启动方式的选择”。

### Codex hook 超时

Codex 0.164 起（含 Mac 上的 0.167）对 `SessionEnd`、`Interrupt` hook 的超时上限是 3 秒；其他事件按声明的 10 秒。

- 插件声明为显式 3 秒（不能省略，省略时 Codex 只给 1 秒）。Codex 的信任哈希包含整个插件目录的内容指纹，所以插件更新后每个配置目录要重新信任一次全部 hooks。
- hook 入口先启动总时限保护，再读 stdin：`SessionEnd`、`Interrupt` 在 2.7 秒、其他事件在 9.4 秒时输出一次结果；输出已经开始时最多再等 150 毫秒写完，不截断 JSON。时限从第一个 hook 进程（`bridge.cjs`）启动算起。这是计时器上限，系统极忙时进程调度仍可能让实际结束晚于它（并行单元测试里见过 3.2 秒）。
- 时限到期按失败处理：nxref 展开被拒绝，`nxbridge on/off/status` 返回“结果尚未确认”，nxbridge 的唤醒提示被拦下（`continue:false`），其他事件返回空结果。除 `SessionEnd` 外，输出里附 `systemMessage`：`nxbridge hook timed out after <3|10>s; result unconfirmed`，Codex 显示为警告，hook/completed 里是一条 Warning；`SessionEnd` 不读输出，改为退出码 1 并把同一句写到 stderr。协调器把这两种都记为 hook 超时证据，沿用原有的连续超时提醒。不用退出码 2：Codex 会把 stderr 当作拦截理由，`PostToolUse` 交给模型、`Stop` 变成继续提示。
- 日常路径：hook 进程只读 stdin、检查成员是否已关闭，然后通过 `hook.client` 把原始输入、自己的 PID、`CODEX_HOME` 和 cwd 交给协调器，不加载身份查询和完整 IPC 代码。协调器从这个仍在运行的 hook 进程向上找 Codex 进程（跳过 hook 自身，最多 10 层）：Windows 用协调器常驻的身份助手（每次查询仍取新句柄，不缓存身份；单次查询超时只让这一次失败），Linux 读 `/proc`，Mac 用 `ps`。之后在协调器进程内执行原有的登记和 hook 流程，预算同上（短事件 2.3 秒）。
- 回退：令牌读不到、连不上协调器、协调器是旧版（`unknown_method`）或身份助手不可用，都发生在执行之前，改走完整路径；进入执行后的错误统一报 `hook_execution_failed`，不回退、不重放。通知回执用一次性收据，在 hook 写完输出后确认，10 秒过期。
- 原生 hook 登记时，后台归属检查在同一次请求里只做一次。跳过重复检查的标记只在协调器内部传递，IPC 无法设置。
- 耗时观测：协调器从已接入会话的 hook/completed 记录 Codex 实测的 `durationMs`，每个成员保留最近 40 次；`nxbridge status --json` 的 `capabilities.hookTimings` 按事件给出次数、最近一次、p50、p95 和最大值。没有接入的窗口（用户自己开的原版窗口）没有这项数据；`capabilities.hookObserved` 是 nxbridge 在进入协调器前自己测到的部分耗时，不含 Codex 启动 hook 的时间。
- Windows 测量（p50/p95，毫秒；从直接启动 Node 进程算起，不含 Codex 外层的命令行外壳）：机器较空闲时 `SessionEnd` 154/239、`Interrupt` 183/243；机器很忙时 `UserPromptSubmit` 630/985。这组数字测的是命令 hook 本身。测量时 nxbridge 这一侧剩下的固定开销，主要是插件命令 `node bridge.cjs` 启动 Node 的约 90 毫秒。`PostToolUse` 不启动进程，见下面“hook 与 Mod 的快速路径”。
- Codex 运行每个命令 hook 都先启动会话的命令行外壳：Windows 通常是 `powershell.exe -NoProfile -Command`，没检测到外壳时是 `cmd.exe /C`；macOS/Linux 是 `<shell> -c`，没检测到时是 `$SHELL -lc`。这部分由 Codex 决定，不在上面的数字里。Windows 隔离探测（同一个 `bridge.cjs`，各 3 次取中位数，机器较空闲）：直接启动时 146 毫秒；经 `powershell.exe -NoProfile -Command` 启动时 423 毫秒；PowerShell 加一个空 Node 脚本本身就要约 430 毫秒。原生测试里 Codex 记录的 1.4–1.8 秒，是负载较高时一个只输出标记的极简脚本的整次耗时，包含外壳和宿主开销，各部分没有单独拆分；那次测试只验证输出格式和超时识别，不代表 nxbridge hook 的耗时。

### hook 与 Mod 的快速路径

**Codex `PostToolUse` 走 MCP**

每次工具调用后都会触发 `PostToolUse`。插件声明里只有这一项是 `mcp_tool`：Codex 直接调用已经连着的 nxbridge MCP 服务上的一个隐藏入口，不启动任何进程。这个服务和提供 `nxbridge.*` 工具（旧会话为 `claude.*`）的是同一个进程，隐藏入口不出现在模型的工具列表里。

- **身份**
  - 每次调用时，协调器都从这个 MCP 服务的进程向上重新核验所属的 Codex 进程和代次，不缓存身份。
  - Codex 自己附带的 `_meta.threadId` 要和这个线程自己的 rollout 记录对得上。
  - 主线程和独立的分叉线程都按核验过的进程身份精确对应成员，各自执行自己的 hook 业务。
  - 原生子代理事件里的 `session_id` 仍是主线程的，它的 `PostToolUse` 核验后什么都不做，不会碰主线程的登记和消息。
- **时限**：连接、身份核验和业务处理合用自己的 9 秒上限。协调器超时以后，后台健康恢复会拦住后续调用，不会每次工具调用都等满一次超时。结果不确定时不重放。
- **出错时**：`isError`、超时或服务不存在都不会拦下工具调用。MCP 服务进程崩溃以后，本会话后面的 `PostToolUse` 会立刻失败，Codex 不会自动重连。这一轮剩下的时间里，收不到中途的新消息提示和工具进度，要到下一个命令 hook（下一轮的 `UserPromptSubmit`，或重新打开后的 `SessionStart`）才恢复。
- **仍是命令 hook 的**：`SessionStart`、`SessionEnd`、`Interrupt`、`UserPromptSubmit`、`Stop`、`SubagentStop`、`PermissionRequest`，以及只匹配 `spawn_agent` 的 `PreToolUse`。原因是：
  - 启动时 MCP 未必已经连上；
  - Codex 0.164 不支持 `SessionEnd` 走 MCP；
  - `Interrupt` 的时限很短；
  - 每轮的命令 hook 要保留，作为 MCP 出问题时的恢复入口。
- **版本要求**：`mcp_tool` 从 Codex 0.148 开始支持。更早的版本会因为不认识它而拒绝整个 hooks 文件，nxbridge 的 hook 就全部失效。所以安装和更新要求 Codex 至少 0.164.0，即已实测的最低版本，过旧时拒绝并提示升级。
- **实测**：每个事件的原生 `durationMs` 中位数如下。
  - Windows / Codex 0.164，完整业务：约 30–40 毫秒。
  - WSL / Codex 0.169：约 65–78 毫秒。
  - WSL / Codex 0.170，机器很忙时 MCP 路径的 8 次 hook 中位数约 265 毫秒。

**取件提示的两道保险**

- **按进程身份找成员**：同一个 Codex 会话如果还留着一条离线的旧记录，按会话 ID 查找会命中两条，判为“无法确定”。因此 hook 先按核验过的上下文进程和代次，在活动端点里找成员，找不到才退回按会话查找。两个都活着的候选同时匹配时，仍判为无法确定。
- **失败会报出来**：hook 到协调器的失败会记录下来，按 60 秒限频，并计入健康检查。只有身份核验通过以后才计入。客户端本来就会改走完整路径的那几种错误码不计入。
- **工具结果附带提示**：Codex 调用 `nxbridge.status`、`nxbridge.send_message`、`nxbridge.checkpoint` 时，如果有待收的消息，结果里附带一句取件提示。
  - 每轮只提示一次。
  - 已关闭的成员和子代理不提示。
  - 提示本身出错，不会让一次成功的发送变成失败。

**Claude 一侧**

- 启动和退出两个 hook 用直接执行的形式（`command` 加 `args`），不经过命令行外壳。Windows Claude 2.1.327 实测启动 hook 为 81 毫秒。启动时的 `SessionStart` 只支持命令 hook，所以是命令。
- Claude hook 也走 `hook.client`：协调器用常驻的身份助手核验 hook 进程的上级，再对照官方的 `sessions/<pid>.json`，核对会话和代次。
  - 协调器启动时就在后台准备好身份助手，有 10 秒预算，不占用 hook 的时限。
  - 身份查询阶段的错误、空的消息 socket、网络共享或相对路径的配置目录，都改走完整路径。
- Mod 的写操作里，`state`、`prompt`、`observe` 等有时限的操作走已有的本机 HTTP 通道，不用每次启动 `node bridge.cjs mod`。实测中位数：Windows 约 35 毫秒，WSL 约 33 毫秒。几次实测的数值有浮动。
  - **签名协议**：先签名准备，broker 回签名的就绪应答，附一次性票据；然后提交一次；broker 的回应也带签名。签名用 HMAC-SHA256，由 Mod 环境里的 `crypto.subtle.digest` 拼出来。签名密钥只在打开能力时经由进程通道交给 Mod，从不在 HTTP 上传输。非 ASCII 文字先转义再签名。
  - **何时改走进程通道**：准备阶段或进入执行之前的任何失败（拒绝、端口不通、签名不对、体积超限）都安全地改走进程通道。进入执行以后断开或超时，按“结果不确定”处理，不重放。broker 端的写操作上限是 9 秒。
  - **代理**：Mod 的 `$.http.fetch` 发到 127.0.0.1 的请求也会走 `HTTP(S)_PROXY`，而且默认 30 秒超时、不能修改。设置了代理、又没有在 `NO_PROXY` 里排除本机时，本机 HTTP 的读写都关闭，改走进程通道。
  - **端口**：本机 HTTP 通道的端口由系统随机分配，可能正好分到 Fetch 规范禁止的端口。Mod 的 `$.http.fetch` 会在发出请求前直接拒绝这些端口，本机 HTTP 的读写就只能悄悄改走较慢的进程通道。所以监听时避开这些端口，分到了就换一个重新监听。
  - **发消息**仍走进程通道，时限 135 秒。原因是消息提交以后，broker 还有窗口同步、投递检查和唤醒等后续工作，没法保证在 30 秒内完成。
  - **剩余风险**：broker 恰好在就绪和提交之间退出，同时另一个本机用户抢占了那个端口时，那一条正文可能被对方看到。对方无法伪造结果，也无法改动上下文。Windows 上 Mod 不能使用命名管道，所以保留这一项。

## 运行边界

**Codex 集成**

- Codex 的成员协作、任务分工、调度与子代理提醒通过 MCP 工具命名空间说明提供，子代理委派规则在 `partner` 技能里，不在创建线程或逐条消息时重复注入。正常直出配置下，每个新上下文窗口保留一份；严格第三方工具策略可能隐藏这份说明，不绕过该策略。已有线程不追补：工具说明更新产生的历史副本会在原生压缩后归并，新规则随新建线程或重新加载 MCP 后生效。
- 原版 embedded 窗口没有外部 App Server 端点，不能在运行中凭空挂接。
- 接入自有后台的 remote 窗口受官方 remote 限制：模型没有本地任务工具，`/cd`、`/worktree`、Windows 沙箱设置入口、图片编辑和恢复时权限覆盖等与原生窗口不同；命令、MCP 和认证环境来自后台启动时，版本也可能早于当前 CLI。已知版本不一致时提示，不为升级中断正在运行的会话。普通包装窗口默认走官方原生入口，不受这些 remote 限制。
- Codex 外部消息不保证有原生收件气泡；`watch` 提供只读消息和投递观察。
- Codex 共用 daemon 下，只有用户亲手选定、窗口开着且空闲的线程会被有限唤醒，其余空闲线程不会被主动唤醒；`/new` 后需要重新配对；需要窗口连续性和主动唤醒时用 `codex --no-daemon`。

**Gemini（`agy`）集成**

- 交互式前台 `agy` 窗口通过 `plugins/agy/`（`SessionStart`、`PreInvocation`、`PostInvocation`、`Stop` hooks 与 MCP 服务 `nxbridge_window`）加入或发起房间；无界面 `agy -p` 保持 `user_window: unknown`，不作为用户窗口参与组房间、接回或 `to: op`。
- 支持 `nxbridge open agy [--interrupt]`、`adopt agy` 和 `release agy`（`agy` 也可写 `gemini`）在后台 ACP 与前台窗口间移交房间会话；`nxbridge retire` 仍返回 `runtime_room_managed`（由房间生命周期管理）；`agy` MCP 不提供 `select_partner`（仅限房间）。
- **尚未验证的前台边界：** 已登录 `agy` 前台窗口的空闲主动唤醒和原生 MCP 表单尚未在真实账号上验收。前台 `agy` 当前依靠轮中 `PreInvocation`、每轮最多一次的 `Stop` 续跑、下一次用户输入或收到取件提示后的 `receive_messages` 接收消息；组队和本地提问在窗口内列出选项。只有从原生会话记录核实提示展示后紧接着的用户输入，且只有一组待答时，才接受裸编号或“取消”。带代码的回复可以在原窗口内继续处理有效的选项。仅当窗口内的组队入口失败时才提示独立终端的 `nxbridge room form`。需要空闲自动唤醒时请使用后台 Gemini 或 `nxbridge adopt agy`。
- **新建后台会话时断电或崩溃：** Gemini 刚返回新会话编号，nxbridge 还没来得及把编号或“已收到编号”的标记写进任何一处本地记录，进程就因断电或崩溃退出时，重启后无法分辨这个会话是否已经建好。此时只要确认原进程已经退出、也没有给它派过任务，nxbridge 会再新建一次；原来那个会话不会被使用，闲置在 Gemini 的会话列表里。只要有任何一处标记保存下来，就不会自动再建。nxbridge 仍在运行时，编号保留在内存里，写入恢复后自动补存。

**平台与进程**

- 原生 Windows 与 WSL 不能跨运行环境直接组成同一个本地房间或配对。
- Windows 独立后台进程以挂起状态、脱离启动方 Job 的方式创建；核验它不在任何 Job 中（否则结束它并提示运行 `nxbridge bootstrap`）后，立即加入 nxbridge 的保护 Job（关闭即终止、允许脱离）。归属登记完成前启动助手若被终止，系统自动结束这个挂起的子进程；登记、恢复运行后才解除终止保护，保护 Job 不限制后台进程及其后续启动。创建到加入保护 Job 之间是助手内紧挨着的两步、没有任何等待，但不是内核级原子操作：助手恰好在这一瞬间被强制结束，理论上仍可能留下挂起进程。
- Linux / macOS 的后台进程直接运行，没有挂起孤儿问题，但启动助手恰好在进程启动后、写入归属记录前被强制结束时，仍可能留下一个未登记的后台进程。
- Linux / macOS 上，Node 只能按进程号发送信号。nxbridge 在发信号前一刻再次核对进程代次，但核对和发信号之间仍有极短的窗口：如果目标恰好在这段时间退出、进程号又被系统分给别的进程，信号可能落到那个进程上。Windows 通过同一个进程句柄核验并结束进程，没有这个窗口。
- Node 24 的内置 SQLite 仍可能输出实验特性提示，协议输出写 stdout，诊断写 stderr。

**Claude 与审批**

- 有的 wrapper 会删掉调用方传给 Claude 的 `--settings`，换成它自己的策略文件和模型地址。通过这类 wrapper 启动的 Claude，不能用 `--settings` 改它的模型地址或其他设置。
- 成员消息不能替其他成员执行审批；hold、refuse、用户中断均保留。

## 验收范围

- WSL（Ubuntu-22.04）已完成整套验收。
- Antigravity CLI（`agy`）有使用实际 `agy` 程序的原生测试，覆盖插件校验、ACP 握手、会话创建与恢复、消息往返、`/compact` 和轮中 hook 回执；未登录或模型服务不可用时相应用例跳过。前台身份核验、hooks、安装生命周期与移交另有单元测试与隔离测试，但已登录真实账号上的前台 `agy` 端到端验收（含空闲主动唤醒与原生 MCP 表单）尚未完成。
- 真实模型的长期协作效果，普通用户账户或全新 Windows 机器上的安装，以及 macOS，仍未验收，不能由模拟结果替代。
- macOS 的代码已做静态审查（进程识别用 `ps`、socket 路径长度、Homebrew 安装位置），在 Mac 真机上只验证过下面列出的两处；preflight 和 doctor 会标明 macOS 未验收。
- macOS 的 `ps` 会把不在最后一列的 `comm` 截成 16 个字符，所以所有 `ps` 快照都把 `comm` 放在最后一列，并用实际输出做回归测试，但仍没有 Mac 实机端到端验收。
- 下面两处已在 Mac 真机上验证通过：走共用 daemon 的会话转到后台时选对 Codex 程序，以及 daemon 用户窗口空闲时被叫醒。安装包里的 `tools/collect-macos-evidence.mjs` 直接在安装包里运行，不依赖源码构建。
- 下面几处在 Mac 上只做了模拟测试，没有实机验收（验证步骤见 `tools/macos-validation.md` 第 4 到 6 节）：
  - Codex 把 socket 换成链接时，回收自己启动的后台和 `restart codex`；
  - 手改配置文件后不用 `reload` 即生效；
  - 重新打开窗口后自动送入等待中的消息；
  - 采集器不把进程运行状态的变化当成身份变化，终端证明不要求 `--session`；
  - 新建后台搭档默认用同一配置目录里较新的 Codex。

## 更新

由选定版本的安装程序检查配置、安装新文件和插件，再让新版本的协调器接班。Windows 上已安装的 Gemini 插件目录被占用时，只推迟这个插件的同步，等目录释放后由协调器自动完成。

**协调器交接**

正在运行的协调器支持交接时：

- 协调器忙碌或交接结果暂时无法确认时，安装可以先返回，之后继续交接。支持限时等待的协调器每次暂停房间新派工最多 120 秒，超时恢复派工，等到空闲时还可再暂停一次。这个限制取决于正在服务的协调器版本。
- 同一个协调器连续三次出现相同的非临时交接错误时，暂停自动重试并提示修复步骤。满一小时后有新活动才重试，换了协调器则重新计算。
- 进入交接时，旧协调器先停止接收新请求，把已经接受的工作做完（排空），再交出数据库和公开地址。排空期间出错或超时，旧协调器恢复服务，这次不切换；任何时候都只有一个协调器在写入。
- 新协调器启动后接续 nxbridge 自有后台 Codex 的原生订阅：只接续已加载、进程号和启动代次核验过的专用后台，连的是同一个 Codex 进程，会话 ID 和设置都不变。正常交接时，旧协调器会保持订阅，直到新协调器拿到 Codex 对同一会话的原生确认，正在做的一轮可以继续。
- 接续不了的会话（没拿到确认、超时、连接或进程变了）不强求：新协调器关掉自己的临时连接，按普通重启处理这个会话，消息保留，不重放。
- 新协调器先恢复本地记录（消息、问题、回执、会话归属），然后就开始应答状态查询、取件、按编号读消息，以及给已加入房间或配对的成员排队发信，不必等所有会话都接续完。未加载的空闲会话等来信时再接回，确认订阅后才唤醒。其他请求在启动完成前返回“协调器正在恢复，请稍后重试”。每组会话的接续都有固定时限，超时的交给普通恢复，不拖住其他会话。
- 接续下来的会话还要重新确认连接和状态，并核对交接期间的回执（记录很长时先核对一段，其余在之后的例行核对里接着补）。确认完之前，发给这个成员的消息先排队，确认完再送达；超过时限还没确认完时，转到后台重试，新消息照常投递，结果不明的旧投递不重发。
- 自动完成提醒另外核对：nxbridge 自己启动的后台 Codex 会话如果上一轮已经做完，协调器每次启动后（普通重启也一样）都要先核对上它最近一轮的记录，才恢复自动完成提醒；最近一轮的记录读不全（例如太大）、又和已保存的状态对不上时，等它开始新一轮再恢复。这项核对不影响收发消息。还在确认或核对的会话和原因会显示在 `nxbridge status` 里。
- 交接有固定的总时限，不因轮询延长；核实新协调器中途退出，或者到了时限，旧协调器就放手，之后按普通启动处理。
- 交接期间正好做完的一轮，接班并核对上会话记录后补一次完成提醒和回执，不重复，也不额外给模型送输入。
- 未完成的成员问题保留：正在等答案的一方在交接时断开、自动重连，继续等同一个问题，期限不变。重连的时限只限制重新连上这一步，连上后照常等到问题原来的期限，所以交接时断开得久一些也不会提前结束等待。正在等的一方不支持重连时，这次交接延后，旧协调器照常服务，更新结果写明原因和重试命令。
- 后台 Gemini（`agy`）每个会话由单独的进程托管。协调器交接后按原会话核对进行中的工作和回执。原用户窗口在交接期间提交的审批决定先保存，恢复后只提交给对应的原请求一次。未确认结果的操作不重放。

正在运行的协调器是已知不支持交接的版本时，改用普通的停止再启动：

- 还有未完成的成员问题时，先在有限时间内等它们按原期限结束；没等到就这次不切换，旧协调器照常运行、问题不受影响，更新结果写明原因和重试命令。
- 没有问题在等时停止旧协调器，后台会话按普通重启处理：更新本身不中断正在做的一轮，做完、Codex 释放会话后按原会话接回，消息保留，不重放；这期间有消息在等它时，按“卡住的后台 Codex”交给房间里的其他成员（两方配对时即对方）决定。检查之后、停止之前恰好新提出的问题，和普通重启一样失效，提问的一方能看到结果，不会一直等着。

更新结果分开写明安装是否完成和协调器是否已切换（`brokerRestarted`）、现在由哪个协调器在服务（`servingGeneration`），以及交接情况（`handoff` 里的 `transferred` 为已接续的会话数，`pendingRoutes` 为仍在接续的会话数，`held` 为留给普通恢复的会话数）。没切换成功时，已接受的消息都保留。

更新过程中会逐步打印协调器交接的阶段（预检、预留、准备、封存、等新协调器就绪、完成或失败）和已用时间，卡住时能看出停在哪一步。

Claude 和 Codex 的插件 MCP 都通过 PATH 中的 `node` 启动，安装时只写入桥接脚本路径。这样 Homebrew 更新 Node.js 并删掉旧版本目录后，插件仍能找到新版本。

**命名空间兼容与降级：** 安装或更新时，运行时按插件目录里实际生效的 MCP 服务名工作（规范名为 Codex `nxbridge`、Claude 备用 `bridge`；旧安装或未重启的旧会话仍按历史名 `claude` / `codex` 正常兼容，不会产生重复服务，也不视为故障）。降级到更早版本时，须用目标版本执行一次 `nxbridge update` 并在 `/hooks` 重新信任。

## 卸载

```sh
nxbridge uninstall --dry-run
nxbridge uninstall
nxbridge uninstall --purge
```

- `--dry-run` 只列出将要做的事，不写配置、不删文件、不停进程。
- 默认卸载保留 nxbridge 的配置、配对账本和消息记录，方便以后重新安装。
- `--purge` 会在确认后台进程都已停止后，再删除 nxbridge 私有目录；Claude Code、Codex 和 Antigravity CLI 三种 CLI 的原生会话历史始终不动。

### 卸载步骤

卸载逐步执行，每一步都单独记录：某一步失败不会挡住其他步骤，失败的部分会列出来，处理后重新执行 `uninstall` 即可接着清理。

1. 通过官方插件命令移除 Claude、Codex 和（如已安装并核验归属）Gemini 的 nxbridge 插件（`agy plugin uninstall nxbridge`），并恢复仍保持安装时内容的专属配置项，回收登记的 shell 包装（各端插件均移除后，为 Gemini 生成的 `~/.nxbridge/agy-hooks/` 随私有管理文件一起清理）。已被用户修改的设置、包装区块或归属无法核验的插件目录保留并报告；放在私有目录之外的这类文件只作说明，不挡后面的步骤，也不挡 `--purge`。
2. 停用自动拉起，归档当前房间和配对。
3. 停止仍归 nxbridge 管理的后台会话和协调器；闲置托管 App Server 通过进程代次核验后回收，仍有已加载线程的运行时保留并报告。

只删除能确认属于 nxbridge 的插件缓存、`nxbridge` 命令和 shell wrapper，别人的同名文件不碰；归属核验不了的同级缓存目录跳过，在输出里说明。三种 CLI 的会话历史保留。

### 进程归属

nxbridge 只停止能核验由自己启动的后台进程（核对进程号和代次）；你自己打开的窗口、交给你接管过的会话，以及无法证明归 nxbridge 的进程，一律不停止。

**归属记录**

启动时，归属记录写进 `~/.nxbridge` 里的账本，并在 `~/.nxbridge` 之外另存一份最小副本：

- Windows：`%LOCALAPPDATA%\nxbridge\processes`
- Linux / macOS：`$XDG_STATE_HOME/nxbridge/processes`（未设置时为 `~/.local/state/nxbridge/processes`）

这样即使 `~/.nxbridge` 被删除或账本损坏，卸载仍能找到并停止 nxbridge 自己启动的进程。

- 进程确认退出后，对应记录随之删除；`--purge` 会删除空的副本目录。已经失效、没有对应存活进程的归属记录（例如启动失败的、上次开机前没完成的启动）在卸载时一并清理。
- 仍无法确认的记录会保留，卸载输出列出进程号、代次和记录位置，从 Claude、Codex 之外的终端重新执行 `uninstall` 即可继续。
- `doctor` 会列出尚未确认结果的后台启动和无法证明归属的进程，并给出原因和建议操作。

**“某个进程由谁启动”的核验**

- Windows 用 nxbridge 自带的原生身份助手逐级读取进程句柄（进程号、父进程、创建时间、程序路径取自同一句柄），只在助手不可用时逐个按进程号回退到 Win32_Process 查询，不一次取出全部进程，且两者共用同一个时限。
- Linux / macOS 读取 `ps`（Linux 的单个进程身份读 `/proc`）。
- 上级进程已退出或进程号已被复用，算作链条确实到头。
- 无权读取、中途变化或超出层数，算作“无法确认”，此时不据此停止任何进程，除非目标进程比已核验的最早一级上级更晚启动、不可能是更上层的进程。

**短命令的归属**

nxbridge 自己调用宿主 CLI 执行的短命令（查版本、`claude agents` / `stop` 等，以及修改 Codex 配置时临时启动的 App Server），从创建那一刻起就归 nxbridge 管理，不事后到系统里找进程：

- Windows：原生身份助手以挂起状态创建命令，创建时就原子加入一个专属 Job，然后才放行，命令派生的所有后代都自动在这个 Job 里。Job 设为“最后一个句柄关闭即结束”：超时、输出超限、助手被结束，或者调用它的 nxbridge 进程退出，整棵进程树都会一起结束。
- Linux / macOS：命令在自己的会话和进程组里启动，由一个守护进程看管。守护进程和 nxbridge 之间有一条只有双方持有的管道，nxbridge 崩溃时管道断开，守护进程随即结束整个进程组。
- 账本里只登记直接创建的助手或守护进程，不为了找到真正的宿主进程去枚举系统进程。
- 命令正常结束后，容器里如果还有进程，最多再等 2 秒让它们自己退出（容器已空时不等）。例如 Codex 的 App Server 退出后，它发起的只读 `git ls-remote` 通常在这段时间内结束。超时、助手被结束或 nxbridge 退出时不等，立即结束。2 秒后仍存活的进程，会先把程序名和数量写进 `~/.nxbridge/run/control-survivors.log`，再结束它们；`doctor --json` 的 `controlProcesses` 显示保留日志中的回收次数和最近 10 条。宿主新版本如果开始在这类命令里顺带拉起常驻进程，这里会先看出来。控制台程序自带的 `conhost.exe` 不计入。
- 带 `--bg` 的命令本来就要脱离启动方长期运行，不放进容器。后台 Claude、Codex 仍由独立启动器启动（见“平台与进程”）：直接启动的就是宿主时不查找后代；经由包装命令启动时，Windows 用原生助手的进程快照，Linux 只沿子进程查，macOS 只查同一进程组，都不用 WMI。后台 Gemini（`agy`）由协调器直接持有，与短命令同一种容器，协调器退出时随之结束。
- 宿主命令本身不存在、无权执行或系统资源暂时不足，报成命令失败，资源不足仍会自动重试一次。只有建立容器这一步失败才报 `host_ownership_unknown`，并且会等实际命令结束后再报，不会重放已经执行过的操作。
- Windows 的原生身份助手在安装和更新时就编译好，新运行时在切换前先编译自己的版本，平时的命令只启动已编好的程序。`doctor --json` 的 `windowsHelper` 显示助手版本、位置和是否已准备（交互终端运行 `nxbridge doctor` 会在异常时直接给出修复命令）；没准备好时运行其中给出的 `nxbridge update`。
- 代价：Windows 上每条短命令多启动一次助手，实测多 0.1～0.3 秒。
