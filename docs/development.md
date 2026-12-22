# 开发说明

面向想从源码构建、修改或了解实现的开发者：目录结构、构建安装、安装细节和测试。只想安装使用的话，看仓库首页的 README 和 [user-guide.md](user-guide.md)。

## 目录结构

| 位置 | 放什么 |
|---|---|
| `src/` 根目录 | 只放固定入口：`cli.ts`、`hook-entry.ts`、`mcp-entry.ts`、`mod-entry.ts`、`question-control.ts`，以及全局共用的 `types.ts`、`version.ts` 等少数文件。入口名和发布文件名保持不变，插件按这些名字加载 |
| `src/app/` | 命令行分派与帮助；`commands/` 按命令放实现，运行哪条命令才加载哪条 |
| `src/broker/` | 协调器 `coordinator.ts` 及其服务，各服务管理自己的状态：`requests/`（RPC 请求契约）、`rooms/`（房间、成员与组房间）、`pairing/`（两方配对、选择、解除与恢复配对）、`profiles/`（后台成员模型与推理强度）、`lifecycle/`（后台准备、恢复编排与回收）、`recovery/`（恢复、接手、会话托管与历史）、`delivery/`（消息投递、引用与协作提醒）、`health/`（轮次、资源与运行状态检查及提醒） |
| `src/hosts/` | 后台启动与宿主程序识别；`claude/`、`codex/`、`agy/` 放三种宿主的协议、会话、身份和适配器 |
| `src/integration/` | 模型和宿主接入：`member-rules.ts`（三端成员共用的协作规则源）、`mcp/`（Codex、Gemini 与 Claude 备用 MCP 工具与问答）、`mod/`（Claude Mod 通道）、`hooks/`（hook 处理）、`instructions.ts`（各端宿主提示） |
| `src/install/` | 安装、更新、卸载、兼容检查与私有运行目录 |
| `src/config/` | 配置文件的读取、校验、重载和宿主内修改 |
| `src/ipc/` | 本机通信：socket、RPC、唤醒 |
| `src/process/` | 进程启动、归属、容器与回收；`windows/`、`posix/` 放平台实现 |
| `src/storage/` | 账本、事务、日志与数据保留 |
| `src/shared/` | 多处共用、不依赖具体功能的小工具 |
| `src/tests/`、`src/native-tests/` | 普通测试与使用实际官方 CLI 的原生测试；共用夹具在 `src/tests/support/` |
| `plugins/claude/`、`plugins/codex/`、`plugins/agy/` | Claude、Codex 与 Antigravity CLI（`agy`）插件源文件（`plugins/agy/` 为前台 `agy` 窗口提供 MCP 与 hooks；未装插件时，后台 Gemini 仍由 `src/hosts/agy/` 经 ACP 驱动并按次生成临时 hook 目录）。三端成员的协作规则统一维护在 `src/integration/member-rules.ts`；模型特点与命令速查经 Claude、Codex 插件的 `skills/partner/` 交付，`plugins/agy/skills/partner/` 只带命令速查 |
| `tools/` | 构建、打包、版本同步、依赖方向检查、测试运行与诊断脚本 |
| `docs/` | 使用说明、行为说明、本开发说明、命令速查（`cli-ops.md`）和模型特点（`collaboration.md`，供 AI 读取） |
| `publish/` | 构建生成的发行版，不进仓库；由 GitHub Actions 构建，打版本标签时附到 Releases |
| `.github/` | GitHub Actions：推送时构建一次并测试；打版本标签时发布已通过 macOS 和 Linux 检查的发布包；每周两次检查新旧版本官方 CLI 的兼容性 |

Codex 插件包里的文件一旦有字节变化，用户就要在 Codex 里用 `/hooks` 重新授权，所以 `plugins/codex/` 的内容和发布文件名都要保持稳定。

## 实现约定

下面几条是跨模块的约定，改到相关代码时要一起遵守；检查和测试会拦下违反它们的改动。

### 启动时的状态恢复

- 协调器启动时，持有持久状态的各个组件按 `Broker.start` 里写明的固定顺序，各自恢复自己的状态：成员与回收、配对异常、窗口绑定、投递计数与提醒等。打开数据库时的修复仍在 `Store` 的构造过程里完成，不属于这份顺序。顺序集中写在这一处。新增持有状态的组件时，要把它的启动恢复登记进这个顺序，不能另找地方偷偷恢复。
- 只存在于内存里的东西（锁、进行中的 Promise、发信许可等）重启后一律不恢复，由各自的正常流程重新建立。
- 新增会持有状态的功能，验收时要加“在每个中间状态重启协调器”的测试：在流程的每一步之间重启，确认能接着做完，或者给出看得见的结果，不会卡住，也不会重复。

### 接班期间的请求和会话栅栏

- 接班的协调器做完本地恢复就开始应答，但启动完成前只处理 `src/broker/startup-routes.ts` 里 `STARTUP_SERVING_METHODS` 列出的请求（状态、取件、按编号读消息、给已有配对排队发信），其余请求返回 `starting`。要往名单里加请求，先确认它在这段时间不会新建或改动配对、不启动或唤醒会话、不做可用性探测。
- 交接时接续下来的会话，在重新确认连接和状态、并核对过一段回执之前处在投递栅栏里（其余回执由例行核对接着补）：它的原生事件照常记录（轮次、回执等），但由此引起的投递、唤醒、启动新进程或新一轮、停止、回收和提醒都要等栅栏撤掉（重新接上同一个会话的订阅不算在内，栅栏期间就可以做）；发给它的消息只保存排队，不提交也不唤醒。用户自己明确执行的命令（例如 `nxbridge restart codex`）不受这个栅栏限制。栅栏只由这次确认撤掉，不等完成记录的核对；超过时限时转入降级，降级撤掉栅栏、恢复完整处理，只是不重放结果不明的投递。普通重启不设投递栅栏。
- 完成提醒的核对和投递栅栏分开：协调器每次启动后，每个有已保存完成状态的自有后台会话都要先核对上最近一轮的记录，才恢复自动完成提醒。核对在后台单独进行（同一会话同时只跑一次，两次之间至少隔 5 秒），只影响自动完成提醒和状态显示，不参与投递、健康检查和对账，也不阻止下一次交接的封存。

### 接手期间的投递和生命周期

- 后台 Codex 会话被临时接手（`nxbridge open codex`，或 `codex resume` 连到正在后台运行的会话）时，投递和空闲唤醒照常；启动、停止、回收、重启、改模型设置和交接时的认领，都要显式检查接手状态。`ownedCodexRoute()` 只回答“有没有可用的物理订阅”，不能当作生命周期授权；新增调用点时要自己判断是否需要检查接手。
- 发给 Codex 的消息为什么暂缓，只在 `src/broker/delivery/codex-delivery-gate.ts` 判断一次，唤醒、状态显示和投递提醒都读它，原因文字在 `codex-delivery-hold-text.ts`；不要在别处再推一遍。
- 接手窗口里的权限改动：打开前记下原权限、全部关窗后比较、保留或改回的选择都归 `src/broker/recovery/takeover-permission.ts`（Codex 侧证据在 `src/hosts/codex/codex-takeover-permission.ts`），文案在 `takeover-permission-copy.ts`。没回答的选择按保留处理，不能让投递、重启或更新因此暂缓；只有改回已提交、结果还没核对清时才暂缓投递。

### 完成提醒的额度记录

- 自动提醒额度按配对里的前台成员记成一条持久记录（现在是第 2 版）：后台结束时拦一次、前台结束时拦一次、叫醒前台，这三种干预共用这一份额度，由真人在前台的输入补充。每次预约总处在六种状态之一：已预约、可重试、已开始、已完成、已退还、已释放。状态只经由同一个转移函数改变，额度的增减由前后两个状态推出，不在各处单独加减。
- 读到本程序以前写下的第 1 版记录时，按原来的含义换算成新状态继续使用，下次写入时存为第 2 版，已用额度不变。
- 读到认不出的版本（例如换回旧版本后，遇到新版本写下的记录）时，停用自动提醒并在状态里写明，不重置额度，也不阻断正常的停止和状态查询。

### 模块之间的依赖方向

- `npm run check` 会检查低层目录不引用高层目录：
  1. `src/shared/` 不引用其他任何源码目录；
  2. `src/storage/` 不引用 `src/broker/`、`src/hosts/`、`src/integration/`、`src/install/`、`src/app/`；
  3. `src/config/` 不引用 `src/process/`、`src/ipc/` 以及 `src/broker/`、`src/hosts/`、`src/integration/`、`src/install/`、`src/app/`；
  4. `src/process/` 不引用 `src/ipc/` 以及上面这五个目录；`src/ipc/` 不引用这五个目录；
  5. `src/hosts/` 不引用 `src/broker/`；
  6. 只有 `src/app/`（命令入口）自己能引用 `src/app/`。
- 检查覆盖普通引用和纯类型引用、重新导出、字面量的动态 `import()` 和 `require`；测试目录（`src/tests/`、`src/native-tests/`）不在检查范围内。
- 现有的违规记在 `tools/import-boundaries-baseline.json` 里，这份清单只许变短：新出现的违规在任何位置都会让检查失败；已经消除的违规如果还留在清单里，检查也会失败，所以修掉一处就要同时删掉对应的那一条。不要往清单里加新条目。
- 检查脚本是 `tools/check-import-boundaries.mjs`，它自己的测试在 `tools/check-import-boundaries.test.mjs`。

## 与官方 nxbridge 的有意差异

本仓库定期合并官方 main。下面这些行为是本仓库有意与官方不同的地方，合并时即使官方代码能干净合入，也要核对没有被改回去：

- **扫描旧日志时可以发信（2026-12-22 起）：** 官方每轮只读 75 毫秒、隔 5 秒再读，没读完就当成续开核验，要求 AI 先不创建成员；这时发出的消息在确认不是续开后没有补发。本仓库里，Claude 读取旧日志超过 75 毫秒时先完成窗口登记，后台连续异步读取，不进入每 5 秒一次的续开核验。只有真实证据需要核实或读取失败才按核验流程处理。合并时保留 `scanning` 提示和草稿补发，尤其要检查 Claude 和 Codex 核验结束后成员编号不变的情况。没有原搭档的新会话复用第一次发信的事务，原房间的消息仍按成员资格核对。协调器重启、SDK 更换进程和清空对话的回归用例见 `src/tests/room-formation-broker.test.ts`。
- **第一次发信自动组房间（2026-12-14 起）：** 官方在同目录有现成窗口或可接回的后台会话时，弹出原生表单让用户选。本仓库的第一次发信不看现有会话、不弹表单，给每个启用的宿主新建后台成员后立即组房间并发出原消息；用户想用自己的窗口时，在第一次发信前自己打开 `/nxbridge room`。成员看到的提示和协作规则（`src/integration/member-rules.ts`、`plugins/claude/hooks/register.js` 的 ListAgents 提示）也按这个行为写，不提“用户在表单里选”。
- **第一次发信的消息和房间一起提交（2026-12-14 起）：** 官方在保存组房间计划前检查引用和图片，遇到旧版本留下的无效草稿时会关闭旧计划，并拒绝当次新消息。本仓库把房间、启动预留和原消息放在同一事务里，失败整体回滚并返回具体原因。只有新消息成功提交后，才作废可以被替换的旧草稿。
- **`hosts.claude.sdk_user_prompt` 也决定用户窗口（2026-12-14 起）：** 设置打开时，官方把 SDK 用户轮次里的提问（`ask_user` 和原生 `AskUserQuestion`）都改成由 AI 在回复里用文字问，窗口仍不算用户窗口。本仓库的 `ask_user` 沿用官方做法；原生 `AskUserQuestion` 直接交给宿主显示，T3 Code 里能看到选项。SDK 用户轮次所在的窗口记为 `user_window=here`，其他成员要问用户的问题也转到这个窗口。配置确认和配对码的本人核验不变。

## 开发与安装

### 环境要求

需要 **Node.js 24 或更新的版本**（需内置 `node:sqlite`），以及已安装的官方 CLI：

- **Claude Code** 和 **Codex CLI**（安装阶段预检并安装插件）；
- **Antigravity CLI（`agy`）**（可选；本机装好 `agy` 且配置未关闭时，`setup` 会校验并安装 `agy` 插件，组房间自动包含 Gemini 成员；可从交互式 `agy` 前台窗口加入或由协调器在后台运行，未登录时后台停在需要登录的状态，登录后自动继续）。

已测试的版本是 Codex 0.164.0、0.166.0 和 Claude Code 2.1.308、2.1.316、2.1.317、2.1.332、2.1.337（版本号带 `-dev` 的构建按未测试处理）。Codex 这两个版本在提权 Windows 上用实际官方程序完成了协议测试；成员规则的原生送达在 Windows 上用 Claude Code 2.1.337、在 WSL 上用 2.1.332 验证过，2.1.308、2.1.316、2.1.317 只测过通信；Codex 0.166 的共用后台服务（daemon）模式在 WSL ext4 上用实际 daemon 验收。Antigravity CLI（`agy`）有使用实际 `agy` 程序的原生测试，覆盖插件校验、ACP 握手、会话创建与恢复、消息往返、`/compact` 和轮中 hook 回执；未登录或模型服务不可用时相应用例跳过，已登录 `agy` 前台窗口的空闲主动唤醒和原生 MCP 表单尚未在真实账号上验收。Codex 各版本的兼容情况见 [behavior.md](behavior.md) 的“Codex 版本兼容”。

### 构建与安装

```sh
npm ci
npm run build:publish
node publish/nxbridge.mjs setup
nxbridge codex
```

`npm run build:publish` 生成 `publish/`：它是压缩打包后的完整发行版，依赖都已打包在内，不需要 `node_modules`。拿到 `publish/` 的机器只要有 Node.js 24 或更新的版本，就能直接 `node publish/nxbridge.mjs setup` 安装。

### `setup` 做什么、不做什么

`setup` 在 nxbridge 私有目录准备 Claude、Codex 插件，通过各自的官方插件命令安装，并通过 Codex 官方配置接口合并限定在 `nxbridge` 命名空间下的工具设置（更新旧版时自动移除 nxbridge 之前登记的 `claude` 命名空间）。本机装有 `agy` 且配置未关闭（`hosts.agy.enabled` 不为 `false`）时，还会用 `agy plugin validate --strict` 预检并用 `agy plugin install` 同步 Gemini 插件，保留用户原有的启用/停用状态（`agy` 缺少插件命令时不阻塞 Claude 和 Codex 安装，后台仍按需经 ACP 启动）。

- 它不会修改模型、审批、沙箱或 hooks 信任，也不安装系统服务或修改 shell profile。
- 已有同名 MCP 配置会明确报冲突，不会被覆盖。

**安装前检查**

- 检查 Node.js 版本和 `node:sqlite`，本机装有的 Claude Code、Codex CLI 和 `agy` 的版本与能力，以及已有的同名市场、命名空间配置和 `nxbridge` 命令有没有冲突。
- 任何一项不通过就不写入，并说明原因。
- Codex 最低要求 0.164.0：认出版本号低于它时，在安装和更新前拒绝并提示升级；`--version` 输出无法识别（例如自定义包装命令）时，以必需能力预检结果为准。Claude 按必需能力预检判断。
- 调用各 CLI 的检查命令按程序逐个执行，失败时一定给出退出码和输出片段。

**命令行参数**

- `setup` / `update` 的 `--help` 只显示帮助；未知参数、缺值和非法位置参数在预检之前报错，不产生任何副作用。
- 只想看会做什么、不实际改动时，加 `--dry-run`，它和正式安装做完全相同的检查；`--dry-run` 会清理本次预检新建的空归属目录。
- 只生成插件文件、不碰宿主 CLI 配置时，用 `--prepare-only`。

```sh
nxbridge setup --dry-run
nxbridge update --from <新的 publish 目录>
nxbridge setup --prepare-only
```

### 私有运行目录

安装时会把 `publish/` 复制到 nxbridge 私有目录（`~/.nxbridge/runtime/<版本>`）。插件、`nxbridge` 命令和 shell wrapper 都从这里运行，所以**装好后原工程目录可以移走或删除**。

私有目录只保留当前版和上一版；更旧的版本如果还在被运行中的进程使用，会等它退出后在下次更新时清理。

### 更新、修复与中断后续装

`setup` 可以重复执行：已安装时它就是更新和修复，`update` 是同一命令的别名。每次执行会：

- 重新生成插件文件，同步 Claude、Codex（以及本机已安装且启用的 `agy`）的插件。Claude 和 `agy` 走官方命令；Codex 没有官方更新命令，改为同步 nxbridge 自有的插件缓存，启用状态和 hooks 信任保持不变。
- 平滑重启 broker，现有会话和 App Server 不受影响。
- 最后用中文列出已打开窗口还需要的操作。

安装或更新中途被打断（进程被杀、文件被占用）时，直接再运行一次 `setup` 或 `update` 就会接着完成。

- 如果被打断后有文件被改过，它会列出具体文件和处理办法，不会覆盖。
- Windows 上文件暂时被占用时会自动短暂重试，仍然不行就报告占用它的进程（能查到的话）。
- 之前记下的启动程序已经不在了（比如 Claude 桌面端自动更新后删掉了旧版本目录），不会让安装停下。安装本身只需要找到能运行的 Codex 和 Claude 命令；以后在后台启动时用哪个程序，按“启动方式的选择”重新挑选，挑不出来也只在结果里提示怎么修。
- `--dry-run` 做同样的检查：安装要用的命令找不到时，预演阶段就会报出来。

**升级到新版本**

- 用 `--from` 指定新构建的 `publish/` 目录。
- 不带 `--from` 时沿用上次的安装来源；来源已经不在的话，就用私有目录里已安装的版本做修复。
- `setup` / `update` 一开始就把命令连同原参数交给要安装的版本执行（续装时不带 `--from` 用上次选定的版本，带了 `--from` 就用新指定的来源；0.1.15 及更早版本续装时总是先交给上次选定的版本，要换来源须用新发布包的 `node nxbridge.mjs update --from <新 publish 目录>`），所以从已装好的 `nxbridge update` 发起，也是由新版本自己的安装程序完成，一次就生效。这个行为从 0.1.2 起才有。0.1.2 到 0.1.8 在交接前核对发布目录时，要求构建清单里的文件顺序和它自己遍历目录的顺序完全一致；0.1.9 起发布包改用官方按字节排序的清单，这些旧版本会报 `runtime_drift` 并停下，不改动已装的版本。所以从 0.1.8 或更早的版本升级，请执行 `node <新 publish 目录>/nxbridge.mjs update --from <新 publish 目录>`。

### `nxbridge` 命令的位置

`setup` 还会在一个已经在 PATH 里、且当前用户可写的用户目录放一个 `nxbridge` 命令，此后可以直接运行 `nxbridge status`、`nxbridge restart codex` 等。

- 新安装依次优先选 `~/.local/bin`、`~/bin`、用户自己的 npm 全局目录、当前用户可写的 Homebrew 目录，再到其他用户目录。
- 不会选 Rust（`~/.cargo/bin`）、Go、pyenv / rbenv / asdf、nvm / fnm / volta / mise 这类工具专用目录，也不会因为管理员能写就选 Program Files。
- 不需要管理员权限；已经装好的命令位置保持不变。
- dry-run 和安装结果都会显示选了哪个目录、为什么。
- 它不修改 PATH，也不覆盖不属于 nxbridge 的同名文件。
- 可以用 `--bin-dir <目录>` 指定目录，这个目录必须已经在 PATH 中，不存在的话会自动创建。
- 找不到合适目录时，安装结果会给出可直接运行的完整命令。没有 `nxbridge` 命令时，用 setup 输出的完整命令代替。

### 安装或更新后的重新加载

安装后，Claude 原窗口用 `/reload-plugins` 加载；Codex 和已打开的前台 `agy` 窗口需新开或重开会话以加载新工具；后台 Gemini 由协调器下次启动时直接使用新运行时。

更新后，已打开的窗口要重新加载才会用上新版本：

- **Claude：** 窗口执行 `/reload-plugins`；如果在用 `bridge` MCP 备用入口，再到 `/mcp` 里重新连接。
- **Codex：** 信任 hooks 后，nxbridge 后台的 Codex 会在空闲时自动按原会话重启（Windows 上独立后台还没启动时，先在普通 PowerShell 运行一次 `nxbridge bootstrap`），或执行 `nxbridge restart codex`（不要在要重启的那个 Codex 里执行）；你自己开的 Codex 窗口，按提示退出后用原会话 ID 恢复。
- **Gemini：** 后台 Gemini（`agy`）由协调器直接持有；更新交接时会等待当前轮次完成后关闭旧进程，之后由新协调器在下次唤醒时按原会话恢复并直接使用新版本运行文件，无需手动重新加载。你自己打开的前台 `agy` 窗口，退出后按原会话重新打开（`agy --conversation <会话 ID>`）即可加载更新后的插件。

前提条件：

- Claude 和 Codex 的登录和项目目录信任须已在原生界面完成，否则后台会话可能等待人处理，或不会加载 Mod。
- Codex hooks 必须在 Codex 原生 `/hooks` 中获得信任，nxbridge 不代写信任记录。
- 使用 Gemini 时，须完成 `agy` 登录（运行 `agy acp --login`，或按 agy 说明配好 API key / Google Cloud 凭据）。

## 验证

```sh
npm test
npm run test:native
npm run test:native:target
npm run check
```

| 脚本（`npm test` / `npm run …`） | 覆盖范围 |
|---|---|
| `npm test` | 普通测试：房间、配对、队列、幂等、暂停、断连、持久恢复、Mod / ACP 契约、资源归属和 shell 包装的参数转发、编码保留与撤销 |
| `test:native` | 在独立临时配置下使用实际安装的官方 CLI：Claude、Codex 配合本机模拟模型接口验证安装、配置保留、App Server、MCP、Claude 后台 Mod 和消息往返；`agy` 在有登录或 API key 时验证 ACP 会话、消息往返、`/compact` 和轮中 hook 回执，否则跳过 |
| `test:native:target` | 临时下载官方 Codex 0.166.0 二进制，验证后清理，不升级用户安装 |
| `check` | 版本号和修订号是否同步、模块之间的依赖方向（见“实现约定”）和类型检查 |

- shell 用例在对应 shell 可用时执行；Windows 上验证 PowerShell，Bash / Zsh 明确跳过。
- Claude 原生后台集成用例在 Windows 运行；托管子进程用例在 Linux 运行，其他系统明确跳过。
- 测试不修改用户真实 CLI 配置，并在结束后清理自己的配置和进程；Claude、Codex 的原生测试使用本机模拟模型接口，`agy` 原生测试在有登录或 API key 时会发出少量真实请求，否则跳过。
- GitHub Actions 每次推送只构建一次，之后的测试都用这份构建结果：
  - macOS 上运行普通测试，并安装官方 Codex 和 Claude Code CLI，配合本机模拟模型运行原生测试。这部分决定能否发版。
  - 其余移植到 macOS 的原生测试（Claude 后台、共用后台等）也会运行，结果仅供参考，不阻止发版。
  - Linux（Node 24、26）上运行普通测试，这部分也决定能否发版。
  - Windows 上运行普通测试，结果仅供参考，不阻止发版；Windows 的完整测试在发版前于本机运行。
- 打版本标签时不重新构建，直接发布同一提交在 main 上通过 macOS 和 Linux 检查的那份发布包。
- 每周两次用最新版和最低支持版本的官方 CLI 运行原生测试，并在 Linux 上运行全部原生测试，只用于及早发现兼容问题。Windows 测试机的进程都在不允许脱离的 Job 里，启动不了独立后台，所以 Windows 只跑不依赖独立后台的那部分原生测试；完整的原生测试要在不受这种限制的真实 Windows 上运行。
- CI 里的原生测试不调用真实模型，也不需要任何账号或密钥。ChatGPT 应用界面、合盖休眠等场景只能在 Mac 真机上人工验证，见 [tools/macos-validation.md](../tools/macos-validation.md)。
- GitHub 的 Windows 测试机把进程放在不允许脱离的 Job 里。普通测试中，需要完全独立的后台进程才能成功的用例，以及持久 PATH 回退的集成用例（普通测试的测试机没有把 Node 登记进系统 PATH），在这种环境下明确标为跳过，在普通 Windows 机器上照常执行；拒绝启动、重试等路径在测试机上照常测试。原生测试的任务会把官方 CLI 和 Node 登记进测试机的用户 PATH。
