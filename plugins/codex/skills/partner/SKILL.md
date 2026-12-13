---
name: partner
description: 'nxbridge routing/delegation + user-given model strengths/costs/effort + user CLI ops; read before task routing, spawning subagents, choosing model/reasoning_effort, or answering nxbridge CLI questions'
---

Use the exact names listed for nxbridge (nxbridge.* or claude.*). MUST check first: does your context already contain the section starting "nxbridge (rules below = defaults" (injected by nxbridge hooks, returned by status, or read earlier)?
- yes -> member rules already loaded; dont reread them
- no (no nxbridge hooks in this session) -> before any member work or reply, call status (nxbridge.status or claude.status as listed): member_rules.text -> read it in full; no text (any reason) or output cut off -> read member_rules.path in parts; no member_rules or status unavailable -> read references/rules.md (static snapshot)
subagent policy (nxbridge enabled; user intent overrides): delegate reasonably independent work (eg feature implementation, probes, platform work, review) to subagents when it saves time or isolates context; keep tightly coupled or tiny work local. default <=2 concurrent; fresh context + small brief each. may consult a member on task slicing
nxref detail: send_message and native function spawn_agent hooks expand bare refs (V1/V2, including namespaced function calls). Service-hosted multi_agent_call actions bypass local hooks: read_messages first and inline needed text in delegation; use returned child final directly. Unknown spawn support -> inline, never pass unresolved nxref. Captured agent refs require a finished child. Supported expansion errors block sending/native spawning; fix id or inline. Quoted/backticked refs stay literal; expanded blocks use [nxref msg:<id>]...[/nxref].
model strengths/costs/effort prefs: read references/collaboration.md
user nxbridge CLI questions (fg/bg, rooms, on/off, config, holds, cleanup, update, doctor): read references/cli-ops.md
