# nxbridge

让同一台电脑上的 **Claude Code**、**Codex CLI** 和 **Antigravity CLI（`agy`）** 在同一个“房间”里互相发消息、平等协作。三者地位完全相同，任意两个或三个都可以组成房间。

你照常跟其中一个说要做什么，成员会按各自擅长的方向自动分工、互相把关，取长补短，不用你在几个窗口之间来回转述。每个成员仍然是各自的官方程序，用各自的登录、模型服务、上下文和权限。nxbridge 自己只在本机传递消息，不调用任何模型，也不把内容发到别处。

> **这是 [nxbridge/nxbridge](https://github.com/nxbridge/nxbridge) 的非官方改版**，由个人维护，定期合并官方更新，版本号与官方各自独立。想用官方版本，请到官方仓库下载。

和官方版本的主要不同：

- **第一次发信自动组房间：** 不弹选择框，直接新建后台成员；官方在有现成窗口时会让你选。
- **旧会话日志很大时，新会话也能马上协作：** 官方要等旧日志分批读完，这期间会让 AI 先别找搭档。
- **适配 T3 Code 等第三方界面：** 打开 `hosts.claude.sdk_user_prompt` 后，Claude 的提问直接显示在这些界面里。
- **T3 Code 对话收起或归档后可自动解除配对、归档房间：** 默认关闭，用 `collaboration.t3_auto_unpair` 打开。
- **后台 Codex 默认用 `gpt-6.3-astra`（`xhigh`）：** 可以用 `nxbridge partner-profile codex` 改。

原因和细节见[开发说明](docs/development.md#与官方-nxbridge-的有意差异)。

## 它能做什么

- **取长补短：** 成员按各自擅长的方向自动分工，较大的任务先商量好再并行，重要的改动互相审查，不用你指定谁来做。
- **自动组好房间：** 第一次发信时，本机装好并启用的宿主都会在后台新建成员，房间自动组成，不弹选择框、不用你确认。想用自己开着的窗口或接回之前的后台会话，在第一次发信前输入 `/nxbridge room` 自己选。不想让某个宿主参加，在配置里把 `hosts.<宿主>.enabled` 设为 `false`。
- **后台成员可以无人值守：** nxbridge 在后台启动的 Claude 和 Codex 默认全自动运行，崩溃或退出后按原会话自动恢复；Gemini 可由你打开交互式 `agy` 窗口参与房间，或由 nxbridge 在后台按需运行 `agy` 并在有消息时唤醒（前台 `agy` 窗口空闲时还不能被主动唤醒，会在它下一步操作或你下次输入时收到消息；需要你选择时，在窗口里回复选项编号）。
- **消息可靠：** 每条消息都有送达状态，送没送到会如实告诉发信方；结果不明的消息不会自动重发。
- **不动你的模型和权限设置：** 三种 CLI 均通过各自的官方插件、hooks 和 MCP 接入（未装 `agy` 插件时后台仍经 ACP 运行）；安装只添加 nxbridge 自己的插件和工具设置；不改 CLI 本身，不改你的模型、审批和沙箱设置，不装系统服务。

## 三方怎么分工、互相制衡

三个成员地位平等，谁也不是谁的下属；你始终在三方之上，最后由你拍板。它们按各自的强项分工，同时互相盯着对方容易出错的地方：

| 成员 | 擅长 | 由其他成员把关的地方 |
|---|---|---|
| Claude | 理解你的意图和需求、产品和界面、写作 | 后端方案和代码是否正确、边界情况有没有漏 |
| Codex | 后端、安全 | 做得超出需要、过度保守、表达不清、误读要求、只顾眼前的情况、任务没写的就不做 |
| Gemini | 方案和设计、出主意、排查问题、审查、全局判断 | 附和、过度乐观、对较新或冷门的事实太自信、对意图理解浅、细节想当然、长任务后劲不足 |

- 一件事交给最擅长的成员负责；能力接近的领域，由最强的牵头，其他成员帮忙。
- 重要改动由另一方审查；推送、发布这类对外操作，先在房间里说明，得到其他在线成员同意再做。
- 意见不同时看代码和证据，不按多数票。某一部分由谁负责就由谁定；定不下来，或者本该由你决定的事，带着各方意见来问你。
- 分工不是固定的：谁牵头、谁审查，按每次任务的内容来定。

各模型的详细特点见[协作指南](docs/collaboration.md)（英文）。

## 需要什么

| 需要 | 说明 |
|---|---|
| Node.js 24 或更新的版本 | 需要内置的 `node:sqlite`，运行 `node -v` 确认 |
| Claude Code | 已登录（安装时预检） |
| Codex CLI | 已登录，至少 0.164.0（安装时预检） |
| Antigravity CLI（`agy`） | 本机装好 `agy` 且配置未关闭时，`setup` 会校验并安装 `agy` 插件，组房间自动包含 Gemini 成员；运行一次 `agy acp --login` 登录（或按 agy 说明配好 API key、Google Cloud 凭据），未登录时后台停在需要登录的状态，登录后自动继续 |

这三种 CLI 装任意两种就行，三种都装也可以。只装了 Claude Code 和 Codex 其中一个时，`agy` 要能用、配置里没关、也没在 `agy` 里停用 nxbridge 插件，才算第二种；卸载了插件也算，后台 Gemini 照常运行。凑不够两种时，`setup` 在写入任何东西之前停下，写明找到了哪些、还缺什么。

Claude Code 2.1.332 或更新的版本可核验协作规则已送到；版本更早或读不出版本号时，组房间、加成员和收发消息都照常进行，安装、更新、`nxbridge doctor` 和 `nxbridge status --json` 会标明规则尚未确认送到。

已在 Windows 和 WSL（Ubuntu 22.04）上验证。macOS 只在真机上验证过一部分。其他 Linux 发行版应该可以用，但没有单独测过。

## 安装

1. 从 [Releases](../../releases) 下载最新的 zip 并解压，在解压出的 `nxbridge-<版本>` 文件夹里打开终端。
2. 安装：

   ```sh
   node nxbridge.mjs setup --dry-run   # 先预演：做完整检查，不写入任何东西
   node nxbridge.mjs setup             # 正式安装
   ```

   安装会把运行文件复制到 `~/.nxbridge`，用 Claude Code、Codex 以及（如本机装有 `agy` 且未关闭）Antigravity CLI 官方的插件命令装上插件，并放一个 `nxbridge` 命令到你 PATH 里的用户目录。装好后，解压出的文件夹就可以删掉了。

3. 让插件生效并完成登录：
   - **Claude Code：** 在已打开的窗口里执行 `/reload-plugins`，或新开一个窗口。
   - **Codex：** 新开一个会话，在 `/hooks` 里信任 nxbridge 的 hooks。
   - **Antigravity CLI（用 Gemini 时）：** 确认 `agy` 已登录（如 `agy acp --login`）；已有前台 `agy` 窗口需重开以加载插件。
4. 想让后台启动的 Claude 全自动运行，需要你本人先在任意终端运行一次 `claude --dangerously-skip-permissions` 并接受提示（只需一次）。
5. 检查：运行 `nxbridge doctor`。

## 使用

在项目目录里打开 Claude Code、Codex 或交互式 Antigravity CLI（`agy`），像平常一样交代任务就行，一般不用说该谁来做。想指定时直接说，比如“这次让 Codex 审查一下”“问问 Gemini”。

第一次发信时自动组房间：其他成员直接在后台启动，不弹选择框。想用自己开着的窗口或之前的后台会话，第一次发信前在 Claude 输入 `/nxbridge room`、在 Codex 输入 `nxbridge room`，在选择框里自己选（在 `agy` 窗口里按提示直接回复选项编号）。想看后台成员在做什么，运行 `nxbridge open codex`、`nxbridge open claude` 或 `nxbridge open agy`（`agy` 也可写 `gemini`）。已在房间里时，在 Claude 输入 `/nxbridge room`（或 `/nxbridge pair`）、在 Codex 输入 `nxbridge room`（或 `nxbridge pair`），可以查看成员、加入缺少的成员。

常用命令：

| 命令 | 作用 |
|---|---|
| `nxbridge status` | 查看房间和各成员的状态 |
| `nxbridge doctor` | 检查安装和运行状态 |
| `nxbridge open codex` / `open claude` / `open agy` | 打开后台的 Codex、Claude 或 Gemini，看它在做什么（`agy` 也可写 `gemini`） |
| `nxbridge adopt` / `release codex\|agy` | 在用户窗口与后台托管之间长期移交 Codex 或 Gemini 会话 |
| `nxbridge partner-profile <codex\|claude\|agy>` | 查看或修改后台成员的模型、推理强度（Codex 另有服务档位） |
| `nxbridge on` / `off <claude\|codex\|agy>` | 暂时关闭或重新打开某个成员的 nxbridge |
| `nxbridge room form` / `grow --member <成员 ID>` | 在终端里组房间或加成员 |
| `nxbridge room leave --room <房间 ID> --member <成员 ID>` | 让一个成员离开房间（还有 `create`、`join`、`pause`、`resume`、`archive`） |
| `nxbridge update --from <新版本文件夹>` | 更新到新版本（推荐在新版本文件夹里运行 `node nxbridge.mjs update --from .`，见使用说明） |
| `nxbridge uninstall` | 卸载（加 `--dry-run` 先看会做什么） |

## 文档

- [使用说明](docs/user-guide.md)：安装、权限模式、组房间、后台成员、配置、更新、卸载和遇到问题时怎么办的完整说明
- [行为说明](docs/behavior.md)：各功能的实际行为、限制和已知边界
- [开发说明](docs/development.md)：目录结构、从源码构建、测试和 CI

## 反馈与许可证

安全漏洞请按 [SECURITY.md](SECURITY.md) 私下报告。本仓库不接受 Issue 和 Pull Request。

许可证为 MIT，见 [LICENSE](LICENSE)。
