# nxbridge Claude 插件

本插件让 Claude Code 作为平等成员，与 Codex CLI 和 Antigravity CLI（Gemini）在同一个房间里协作。它保留 Claude 的原生会话、工具、审批和 peer inbox，通过 Mod 向 `ListAgents` 增加房间成员，并只接管发往 `nxbridge:<成员名>`、`nxbridge:all`、`nxbridge:op`（及旧式两方配对的 `nxbridge:codex`）的 `SendMessage` 调用。

Mod 还会按宿主记录的当前轮次来源路由 `AskUserQuestion`：其他成员交来的任务先问对应的任务发起成员，收到回答后返回原生答案与来源说明；对方返回 `needs_user`、超时或取消时回退到原生表单。用户直接交代或未知来源保持原生，不改变权限对话框。其他成员发来的显式提问由插件注册的 `answer_question` 作答（需用户决定时提交 `needs_user`）；`ask_user` 把只有用户能做的决定交给用户：本轮是用户在本窗口输入的就直接弹出原生表单，否则转给用户正在对话的成员，答案以消息送回。向正在问自己的那个成员反问会被拦下，其余问题可以并存；等待状态与截止时间可在 `nxbridge status` 查看。

插件同时注册 `/nxbridge` 斜杠命令（如 `/nxbridge room`，兼容 `/nxbridge pair`），以及 `read_messages`、`choose_partner`、`partner_profile`、`recover_partner`、`set_enabled`、`config`、`checkpoint`、`reload_plugins`（和旧式两方配对用的延迟加载工具 `select_partner`）等工具。原生 Mod 不可用时，同包 MCP（服务名 `bridge`，`mcp__plugin_nxbridge_bridge__*`；旧会话的 `codex` 仍兼容识别）提供备用工具入口。

安装方式是在工程根目录运行 `npm ci`、`npm run build:publish` 和 `node publish/nxbridge.mjs setup`（或直接在发布包目录运行 `node nxbridge.mjs setup`）。已打开的 Claude 窗口用 `/reload-plugins` 加载插件，用 `/nxbridge` 查看房间和成员状态。

插件不会转交 child token，不会伪造会话登记，不会替用户批准其他成员的操作。消息已提交不表示对方已读；入站 hold 与 refuse 机制保持不变。实际行为与边界参见工程的 `docs/behavior.md`。

收到含至少两处不同文件、目录或行范围的消息时，正文后附一次并行查阅和编码提醒；正文和账本不变。模型提示、成员规则与技能为精简英文；三端共用的成员规则维护在 `src/integration/member-rules.ts`。

`partner` 技能提供通信入口、协作提示、模型特点与命令速查（`references/cli-ops.md`）。模型文档的唯一维护来源是工程的 `docs/collaboration.md`；安装时复制为 `skills/partner/references/collaboration.md`，与技能一同交付。
