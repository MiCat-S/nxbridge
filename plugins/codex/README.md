# nxbridge Codex 插件

本插件让 Codex CLI 作为平等成员，与 Claude Code 和 Antigravity CLI（Gemini）在同一个房间里协作，提供限定在 `nxbridge` 命名空间下的 MCP 工具以及对应的 Codex hooks（更新前已运行的旧会话重启前继续使用历史 `claude` 命名空间）。

模型直接获得的主要工具包括 `nxbridge.send_message`、`nxbridge.status`、`nxbridge.receive_messages`、`nxbridge.read_messages`、`nxbridge.ask`、`nxbridge.answer_question`、`nxbridge.partner_profile`、`nxbridge.recover_partner`、`nxbridge.set_enabled`、`nxbridge.config`、`nxbridge.checkpoint`、`nxbridge.choose_partner`（旧式两方配对兼容工具 `nxbridge.select_partner`）以及 `nxbridge.resolve_native_request`。

对其他成员交来的任务有疑问时用 `nxbridge.ask`（默认 `audience: "peer"` 问对应成员；只有用户能决定时传 `audience: "user"`），立即提交并等待关联答案，默认十分钟到期。收到其他成员的问题时用 `nxbridge.answer_question` 作答，需要用户决定时提交 `needs_user`。用户直接交代的任务仍按需原生提问，原生审批不被接管。

后台托管的 Codex 经官方 App Server 收信和唤醒；正在干活时，受信任的 `PostToolUse` hook 会在房间模式且宿主能记录工具输出已送入模型上下文时直接内联新消息原文（遇图片或超出预算时改为取件提示），旧式两方配对及无法挂接的窗口则通过取件通知由模型调用 `nxbridge.receive_messages` 读取。插件不改变模型、沙箱、审批策略或用户的 `/hooks` 信任记录。

房间、成员状态、暂停、恢复与需要人工处理的情况可通过 `nxbridge` 命令查询。实际行为与边界见工程的 `docs/behavior.md`。

投递层对至少两处不同的文件、目录或行范围附一次并行查阅和编码提醒，自动投递与取件均生效，消息正文不变。模型提示、成员规则与技能为精简英文；三端共用的成员规则维护在 `src/integration/member-rules.ts`。

`partner` 技能提供通信入口、协作提示、模型特点与命令速查（`references/cli-ops.md`）；未加载 hooks 的会话按技能指引先调用 `nxbridge.status` 读取当前规则，取不到时再读静态备份 `references/rules.md`。模型文档的唯一维护来源是工程的 `docs/collaboration.md`；安装时复制为 `skills/partner/references/collaboration.md`，与技能一同交付。
