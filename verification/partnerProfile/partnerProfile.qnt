// M5c / G9、G13、G23、P4。一个目标和一名发起者；真实宿主值、已核实的实际值和用户选择分存。
// 操作顺序号只判先后，时钟只算退避和提示。成员重新加入可以复用同一进程、同一会话。
// stage 是按成员串行的协调任务。提交标记落盘后、RPC 调用前也是可中断边界。wire 是独立
// 宿主操作，即使原发起者已离房也可能生效。此后只能核实实际值，不能再发同一选择。
// Codex 服务档位、告警作用域及各展示面的计时单列于 profileStatus。
module partnerProfile {
  pure val changing = Set("codex","claudeChild","agy")
  pure val hosts = changing.union(Set("claudeNative"))
  type Profile = { model: str, effort: str }
  pure val empty = { model: "", effort: "" }
  pure val prior = { model: "a", effort: "low" }
  pure val desired = { model: "b", effort: "high" }
  pure val alias = { model: "Model B", effort: "High" }
  pure val later = { model: "c", effort: "medium" }
  pure val edited = { model: "d", effort: "high" }
  pure val partial = { model: "b", effort: "low" }
  // 原生选项 ID 优先。标签按大小写归一后在对应分类中必须唯一，缺目录不构成相符证明。
  pure def resolve(p: Profile, catalog: str): Profile =
    if (p != alias) p else if (catalog == "unique") desired else empty
  type Auth = { room: int, member: int, issuer: int, sid: int }
  pure val auth = { room: 1, member: 1, issuer: 1, sid: 1 }
  type Context = { auth: Auth, endpoint: int }
  pure val context = { auth: auth, endpoint: 1 }
  // 原生持有者包括绑定和启动代次。root 表示核对过真实目录、设备及文件身份的配置根。
  type Transfer = { room: int, member: int, sid: int, holder: int, root: int, lease: int }
  pure val noTransfer = { room: 0, member: 0, sid: 0, holder: 0, root: 0, lease: 0 }
  type Choice = { id: int, at: int, auth: Auth, wanted: Profile }
  pure val none = { id: 0, at: -1, auth: auth, wanted: empty }
  pure val original = { id: 1, at: 0, auth: auth, wanted: prior }
  type Ticket = { scope: Context, revision: int, choice: int, actual: Profile }
  pure val blank = { scope: context, revision: 0, choice: 0, actual: empty }
  type Remote = { phase: str, id: int, endpoint: int, sid: int, value: Profile }
  pure val free = { phase: "", id: 0, endpoint: 0, sid: 0, value: empty }
  type State = {
    host: str, owner: bool, member: bool, issuer: bool, enabled: bool, paused: bool, busy: bool,
    blocker: str, scope: Context, revision: int, serial: int, now: int, catalog: str,
    intent: Choice, last: Choice, queued: Choice, resolved: Profile, status: str, code: str, submitting: bool, warning: bool,
    unknownAt: int, failedAt: int, due: int, evidence: int, verified: Context, dirty: bool,
    foreground: bool, returned: bool, change: Choice, actual: Profile, reported: Profile, lastResolved: Profile,
    root: int, lease: int, transfer: Transfer,
    stage: str, ticket: Ticket, wire: Remote, writes: int, issued: Set[int], checks: int,
    preparing: bool, sends: int
  }
  pure def initial(host: str): State = {
    host: host, owner: true, member: true, issuer: true, enabled: true, paused: false, busy: false,
    blocker: "", scope: context, revision: 1, serial: 1, now: 0, catalog: "unique",
    intent: original, last: original, queued: none, resolved: prior, status: "applied", code: "", submitting: false, warning: false,
    unknownAt: -1, failedAt: -1, due: 0, evidence: 0, verified: context, dirty: false,
    foreground: false, returned: false, change: none, actual: prior, reported: prior, lastResolved: prior,
    root: 1, lease: 0, transfer: noTransfer,
    stage: "", ticket: blank, wire: free, writes: 0, issued: Set(), checks: 0,
    preparing: false, sends: 0
  }
  pure val agy = initial("agy")
  pure def managed(s: State): bool = s.owner and s.member
  pure def ready(s: State): bool =
    managed(s) and s.enabled and not(s.paused or s.busy or s.foreground) and s.blocker == "" and s.transfer == noTransfer
  pure def authorized(s: State,c: Choice): bool = managed(s) and s.issuer and c.auth == s.scope.auth
  pure def writable(s: State): bool = ready(s) and authorized(s,s.intent) and changing.contains(s.host)
  pure def unavailable(s: State): bool = s.wire != free or s.stage != ""
  pure def needsRead(s: State): bool =
    s.submitting or s.status == "unknown" or s.evidence > 0 or s.returned or s.dirty or
      (s.status == "applied" and s.verified != s.scope)
  pure def snapshot(s: State): Ticket =
    { scope: s.scope, revision: s.revision, choice: s.intent.id, actual: s.actual }
  pure def active(s: State): bool =
    ready(s) and s.ticket.scope == s.scope and s.ticket.revision == s.revision and s.ticket.choice == s.intent.id
  // 本地任务结束就丢弃未送达的回执。只有尚未完成的原生调用仍占用宿主。
  pure def release(s: State): State =
    { ...s, stage: "", ticket: blank, wire: if (s.wire.phase == "running") s.wire else free }
  pure def revise(s: State): State = { ...s, revision: s.revision+1 }
  pure def clearIssue(s: State): State =
    { ...s, code: "", warning: false, failedAt: -1, unknownAt: -1, submitting: false, due: 0 }
  pure def expected(s: State): Profile =
    if (s.resolved != empty) s.resolved else resolve(s.intent.wanted,s.catalog)
  pure def choose(s: State,c: Choice): State = {
    val reset = c.wanted == empty
    // reset 只撤销成员选择，保留宿主当前值。last 不携带任何旧警告、旧资格或未结请求。
    revise({ ...clearIssue(s), intent: if (reset) none else c, status: if (reset) "" else "pending",
      change: if (s.change.id < c.id) none else s.change,
      last: if (reset) none else s.last, queued: none, resolved: empty, lastResolved: if (reset) empty else s.lastResolved })
  }
  pure def command(s: State,p: Profile): State = {
    val c = { id: s.serial+1, at: s.now, auth: s.scope.auth, wanted: p }
    val t = { ...s, serial: c.id }
    if (not(authorized(s,c)) or (p != empty and not(changing.contains(s.host))) or
      (p == alias and s.host != "agy")) s
    else if (unavailable(s) or needsRead(s) or s.queued != none) { ...t, queued: c }
    else choose(t,c)
  }
  pure def failed(s: State,code: str): State =
    { ...clearIssue(s), code: code, status: "failed", failedAt: s.now }
  pure def unknown(s: State): State =
    { ...clearIssue(s), status: "unknown", code: "agy_profile_unverified",
      unknownAt: if (s.unknownAt >= 0) s.unknownAt else s.now, due: s.now+5000 }
  pure def applied(s: State,choice: Choice,mismatch: bool): State =
    { ...clearIssue(s), status: "applied", warning: mismatch, intent: choice, last: choice,
      verified: s.scope, reported: s.actual, dirty: false,
      resolved: if (choice == s.intent) expected(s) else choice.wanted,
      lastResolved: if (choice == s.intent) expected(s) else choice.wanted }
  pure def verify(s: State): State = {
    val t = { ...s, dirty: false, returned: false, change: none, evidence: 0, verified: s.scope, reported: s.actual }
    val wanted = expected(s)
    val matches = wanted != empty and wanted == s.actual
    // 只采纳已证实的用户操作，且该变更晚于待处理的显式选择。重启后的宿主默认值没有这种权力。
    val adopt = s.returned and s.change.id > s.intent.id and s.change.id > s.queued.id and s.actual == s.change.wanted
    if (adopt)
      applied({ ...t, queued: none },{ ...s.change, auth: s.scope.auth },false)
    else if (s.evidence > 0 or s.intent == none or s.intent.auth != s.scope.auth) t
    // 旧版选择可能只写了显示名。目录缺失或重名不能证明设置失败，等拿到可核验的映射再判定。
    else if (wanted == empty and (s.submitting or s.status == "unknown" or s.status == "applied")) {
      // 原写入已结束，当前代完整读回了实际值。旧别名仍不明时只允许更晚的新授权取代它。
      if (s.queued.id > s.intent.id and authorized(s,s.queued)) choose(t,s.queued)
      else { ...t, dirty: s.status == "applied" }
    }
    else if (matches and s.status != "failed") applied(t,s.intent,false)
    else if (s.submitting or s.status == "unknown")
      failed(t,if (s.host == "agy" and s.actual.model == wanted.model) "agy_profile_unapplied" else "not_applied")
    else if (s.status == "applied") applied(t,s.intent,true)
    else t
  }
  pure def synchronize(s: State): State =
    if (not(ready(s)) or unavailable(s)) s
    else if (needsRead(s)) {
      if (s.now < s.due) s
      else { ...s, stage: "read", ticket: snapshot(s), checks: s.checks+1, due: s.now+5000 }
    }
    else if (s.queued != none) {
      if (authorized(s,s.queued)) choose(s,s.queued) else { ...s, queued: none }
    }
    else if (writable(s) and (s.status == "pending" or s.code == "catalog_miss")) {
      val resolved = resolve(s.intent.wanted,s.catalog)
      if (resolved == empty) (if (s.code == "catalog_miss") s else failed(s,"catalog_miss"))
      else { ...clearIssue(s), status: "pending", stage: "prepared", submitting: true, ticket: snapshot(s), resolved: resolved }
    }
    else s
  // 持有原调用及其选择时能证明尚未发出，退回 pending。重启丢失调用凭据只能读回。
  pure def unsent(s: State): State =
    if (s.stage != "prepared") s
    else if (s.ticket.choice == s.intent.id and s.ticket.scope.auth == s.scope.auth and s.wire == free)
      release({ ...s, submitting: false, resolved: empty })
    else release(s)
  pure def invoke(s: State): State =
    if (s.stage != "prepared") s
    else if (not(active(s) and writable(s)) or s.wire != free) unsent(s)
    else {
      val wire = { phase: "running", id: s.intent.id, endpoint: s.scope.endpoint,
        sid: s.scope.auth.sid, value: expected(s) }
      { ...s, wire: wire, stage: "rpc", writes: s.writes+1, issued: s.issued.union(Set(s.intent.id)) }
    }
  pure val results = Set("mutate","partial","reject","unchanged")
  pure def execute(s: State,e: str): State = {
    val same = s.wire.endpoint == s.scope.endpoint and s.wire.sid == s.scope.auth.sid
    val result = if (e == "partial") { ...s.actual, model: s.wire.value.model } else s.wire.value
    if (s.wire.phase != "running" or e == "partial" and s.host != "agy") s
    // 调用方已经退出时，宿主仍可完成修改。物理占用在完成时结束，不等待已丢失的回执。
    else { ...s, wire: if (s.stage == "rpc") { ...s.wire, phase: e } else free,
      actual: if (same and (e == "mutate" or e == "partial")) result else s.actual }
  }
  pure def reply(s: State): State = {
    val t = release(s)
    if (s.wire == free or s.wire.phase == "running") s
    else if (s.stage != "rpc" or not(active(s)) or s.wire.id != s.intent.id) t
    else if (s.wire.phase == "reject") failed(t,"rejected")
    else if (s.wire.phase == "partial") failed({ ...t, reported: s.actual },"agy_profile_unapplied")
    else applied(t,s.intent,s.actual != s.wire.value)
  }
  pure def lost(s: State): State =
    if (s.stage != "rpc") s
    else if (active(s) and s.host == "agy") unknown(release(s))
    else release(s)
  // 离房、归档、换会话、失去托管权均撤掉旧请求，不改变宿主。未决证据只用于后续读回。
  // 仍在物理执行的写入保留到结束；失效回执不得更新新成员，即使实际端点未变化。
  pure val revocations = Set("leave","issuerLeave","archive","ownerUser","switch")
  pure def revoke(s: State,e: str): State = {
    val a = s.scope.auth
    val nextAuth = if (e == "switch") { ...a, sid: a.sid+1 }
      else if (e == "archive") { ...a, room: a.room+1 }
      else if (e == "issuerLeave") { ...a, issuer: a.issuer+1 }
      else { ...a, member: a.member+1 }
    val retain = s.submitting or s.status == "unknown" or s.code == "agy_profile_unapplied"
    val saved = if (e == "ownerUser" or e == "switch") none else s.last
    val t = revise(release(clearIssue(s)))
    { ...t, owner: s.owner and e != "ownerUser", member: s.member and not(Set("leave","archive").contains(e)),
      issuer: s.issuer and e != "issuerLeave", scope: { ...s.scope, auth: nextAuth },
      intent: saved, queued: none, last: saved, resolved: if (saved == none) empty else s.lastResolved,
      lastResolved: if (saved == none) empty else s.lastResolved, status: if (saved == none) "" else "applied",
      evidence: if (retain) s.intent.id else s.evidence, dirty: true,
      foreground: e == "issuerLeave" and s.foreground, returned: e == "issuerLeave" and s.returned,
      transfer: if (e == "issuerLeave") s.transfer else noTransfer,
      change: if (e == "issuerLeave") s.change else none, preparing: false }
  }
  pure def transfer(s: State): Transfer =
    { room: s.scope.auth.room, member: s.scope.auth.member, sid: s.scope.auth.sid,
      holder: s.scope.endpoint, root: s.root, lease: s.lease }
  pure val invalidRoutes = Set("oldLease","wrongHolder","foreignRoot","foreignSid","foreignSeat","foreignRoom")
  pure def claim(s: State,e: str): Transfer = {
    val a = transfer(s)
    if (e == "oldLease") { ...a, lease: a.lease-1 }
    else if (e == "wrongHolder") { ...a, holder: a.holder+1 }
    else if (e == "foreignRoot") { ...a, root: a.root+1 }
    else if (e == "foreignSid") { ...a, sid: a.sid+1 }
    else if (e == "foreignSeat") { ...a, member: a.member+1 }
    else if (e == "foreignRoom") { ...a, room: a.room+1 }
    else a
  }
  // 归还只结清原窗口。新的 ACP 必须在同一资格、会话和真实目录内以原接管凭据接续，
  // 再用新代完整读回确认用户修改。普通端点轮换不具备这种继承权。
  pure def register(s: State,e: str): State =
    if (s.host != "agy" or not(s.returned and managed(s)) or s.transfer == noTransfer or
      s.wire.phase == "running" or claim(s,e) != s.transfer) s
    else revise({ ...s, transfer: noTransfer, scope: { ...s.scope, endpoint: s.scope.endpoint+1 },
      dirty: true, preparing: false, actual: if (e == "resumeDefaults") prior else s.actual })
  pure val cuts = Set("restart","handoff","upgrade")
  pure val barriers = Set("disable","pause","busy","preparing","retiring","restarting","permissionHeld","seal")
  pure val commands = Map("set" -> desired,"setAlias" -> alias,"setLater" -> later,"reset" -> empty)
  pure val reads = Set("status","get","doctor","oldResult","otherSession","staleLease","wrongMember","oldObservation")
  pure val times = Map("ms" -> 1,"early" -> 4999,"tick" -> 5000,"quiet" -> 300000)
  pure val events = cuts.union(revocations).union(barriers).union(commands.keys()).union(results).union(reads).union(invalidRoutes)
    .union(times.keys()).union(Set("sync","invoke","reply","lost","read","readFailed","incomplete","cached","preSendBusy",
      "enable","resume","idle","clear","rejoin","issuerJoin","ownerManaged","endpoint","unique","missing","ambiguous",
      "takeover","userChange","return","resumeAcp","resumeDefaults","observed","hostMatch","prepare","dispatch","turnDone"))

  pure def deliverable(s: State): bool = ready(s) and not(unavailable(s))
  pure def advance(s: State,e: str): State =
    if (times.keys().contains(e)) { ...s, now: s.now+times.get(e) }
    else if (cuts.contains(e)) revise({ ...release(s), preparing: false })
    else if (revocations.contains(e)) revoke(s,e)
    else if (e == "rejoin" and not(s.member)) revise({ ...s, member: true })
    else if (e == "issuerJoin" and not(s.issuer)) revise({ ...s, issuer: true })
    else if (e == "ownerManaged" and not(s.owner)) revise({ ...s, owner: true })
    else if (e == "endpoint") revise({ ...s, scope: { ...s.scope, endpoint: s.scope.endpoint+1 },
      dirty: true, change: none, transfer: noTransfer, preparing: false })
    else if (e == "resumeAcp" or e == "resumeDefaults" or invalidRoutes.contains(e)) register(s,e)
    else if (e == "disable" or e == "enable") revise({ ...s, enabled: e == "enable", preparing: s.preparing and e == "enable" })
    else if (e == "pause" or e == "resume") revise({ ...s, paused: e == "pause", preparing: s.preparing and e == "resume" })
    else if (e == "busy" or e == "idle" or e == "turnDone") revise({ ...s, busy: e == "busy", preparing: s.preparing and e != "busy" })
    else if (barriers.contains(e) or e == "clear") revise({ ...s, blocker: if (e == "clear") "" else e,
      preparing: s.preparing and e == "clear" })
    else if (Set("unique","missing","ambiguous").contains(e) and s.host == "agy" and s.catalog != e)
      revise({ ...s, catalog: e })
    else if (commands.keys().contains(e)) command(s,commands.get(e))
    else if (e == "sync") synchronize(s)
    else if (e == "invoke") invoke(s)
    else if (e == "preSendBusy") unsent(s)
    else if (results.contains(e)) execute(s,e)
    else if (e == "lost") lost(s)
    else if (e == "reply") reply(s)
    else if (e == "read" and s.stage == "read")
      (if (active(s) and s.ticket.actual == s.actual) verify(release(s)) else release(s))
    // read 表示新的原生观察或经过核实的重连。modelUnverified 下的 modelProfile 仅为旧缓存。
    else if (Set("readFailed","incomplete","cached").contains(e) and s.stage == "read") release(s)
    // 前一次归还尚未读回时，再次进入同一前台不能抹去已经证实的用户修改。
    else if (e == "takeover" and managed(s) and not(s.foreground) and s.transfer == noTransfer) {
      val opened = revise({ ...s, foreground: true, returned: false, preparing: false, lease: s.lease+1 })
      { ...opened, transfer: if (s.host == "agy") transfer(opened) else noTransfer }
    }
    else if (e == "userChange" and managed(s) and s.foreground and (s.host != "agy" or s.transfer != noTransfer))
      revise({ ...s, actual: edited, change: { id: s.serial+1, at: s.now, auth: s.scope.auth, wanted: edited },
        serial: s.serial+1 })
    else if (e == "return" and s.foreground)
      revise({ ...s, foreground: false, returned: true, dirty: true, due: 0 })
    else if (e == "hostMatch" and managed(s) and not(unavailable(s)) and s.intent != none and
      expected(s) != empty) revise({ ...s, actual: expected(s) })
    // 当前的原生事件可消去已相符的警告。提交中、归还待查和部分观测不能覆盖选择。
    else if (e == "observed" and ready(s) and not(unavailable(s) or s.submitting or s.returned or s.dirty) and
      s.intent != none and s.intent.auth == s.scope.auth and Set("applied","unknown").contains(s.status) and expected(s) == s.actual)
      applied(s,s.intent,false)
    else if (e == "prepare" and ready(s)) { ...s, preparing: true }
    else if (e == "dispatch" and s.preparing and deliverable(s))
      { ...s, preparing: false, sends: s.sends+1, busy: true }
    else s
  pure def path(s: State,es: List[str]): State = es.foldl(s,(a,e) => advance(a,e))
  pure def code(s: State): str =
    if (not(managed(s))) ""
    else if (s.warning) "verification"
    else if (s.status == "failed" and s.now-s.failedAt < 300000) s.code
    else if (s.status == "unknown" and not(s.foreground) and s.now-s.unknownAt >= 300000) "AGY_PROFILE_UNKNOWN"
    else if (s.status == "pending" and s.now-s.intent.at >= 300000) "profile_pending" else ""
  type View = {
    status: str, requested: Profile, effective: Profile, queued: bool, submitting: bool, code: str,
    unknownAt: int, failedAt: int, changing: bool, verifying: bool, deliveryHeld: bool,
    writes: int, reads: int, sends: int, waitingForHost: bool, awaitingAcp: bool, generation: int
  }
  pure def project(s: State): View = {
    status: if (managed(s)) s.status else "", requested: if (managed(s)) s.intent.wanted else empty,
    effective: s.reported, queued: s.queued != none, submitting: s.submitting, code: code(s),
    unknownAt: s.unknownAt, failedAt: s.failedAt, changing: s.wire != free, verifying: s.stage == "read",
    deliveryHeld: ready(s) and not(advance(s,"prepare").preparing), writes: s.writes, reads: s.checks, sends: s.sends,
    waitingForHost: s.preparing and unavailable(s), awaitingAcp: s.returned and s.transfer != noTransfer,
    generation: s.scope.endpoint
  }
  pure def legal(s: State,e: str): bool = {
    val t = advance(s,e)
    val v = project(t)
    and {
      not(v.deliveryHeld), t.writes == t.issued.size(),
      (t.writes > s.writes) implies (e == "invoke" and s.stage == "prepared" and s.submitting and
        s.wire == free and writable(s) and active(s) and not(s.issued.contains(s.intent.id))),
      (s.stage == "rpc") implies (s.wire != free and s.submitting and s.wire.id == s.intent.id),
      (t.wire != free and t.wire.phase != "running") implies t.stage == "rpc",
      invalidRoutes.contains(e) implies t == s,
      (s.transfer != noTransfer and e == "sync") implies t == s,
      (t.scope.endpoint != s.scope.endpoint and t.change != none) implies
        (s.returned and s.transfer == transfer(s) and Set("resumeAcp","resumeDefaults").contains(e)),
      (s.stage == "prepared" and e == "invoke" and t.writes == s.writes) implies
        (not(t.submitting) and t.status == "pending"),
      (s.submitting and commands.keys().contains(e)) implies (t.intent == s.intent and t.submitting),
      (t.status == "unknown") implies (t.host == "agy" and t.unknownAt >= t.intent.at and not(t.submitting)),
      (t.status == "failed") implies (t.failedAt >= t.intent.at and not(t.warning or t.submitting)),
      (t.warning) implies (t.status == "applied" and managed(t)),
      (e == "reply" and not(active(s))) implies (s.intent == t.intent and s.status == t.status and s.submitting == t.submitting),
      (not(managed(t))) implies (v.code == "" and v.status == "" and t.queued == none),
      (revocations.contains(e)) implies (not(t.warning or t.submitting) and t.dirty and t.queued == none and
        (not(s.submitting or s.status == "unknown" or s.code == "agy_profile_unapplied") or t.evidence == s.intent.id)),
      (t.sends > s.sends) implies (e == "dispatch" and s.preparing and deliverable(s)),
      (s.preparing and e == "dispatch" and ready(s) and s.wire == free and s.stage == "") implies t.sends == s.sends+1,
      (s.stage == "read" and Set("cached","incomplete","readFailed").contains(e)) implies
        (t.status == s.status and t.reported == s.reported and t.submitting == s.submitting and t.evidence == s.evidence),
      (reads.contains(e)) implies t == s,
    }
  }
  // 选择已提交且不再产生新请求。假设宿主命令终将结束、连接稳定且可取得完整回读。
  // 五秒到期只允许启动下一次读取。终止前不能再写，无关的读操作不改变进度。
  pure def rank(s: State): int =
    if (s.wire.phase == "running") 5 else if (s.wire != free) 4
    else if (s.stage == "read") 1 else if (not(needsRead(s))) 0
    else if (s.now < s.due) 3 else 2
  pure def progress(s: State): bool = {
    val fair = if (s.wire.phase == "running") Set("mutate","unchanged")
      else if (s.wire != free) Set("reply")
      else if (s.stage == "read") Set("read")
      else if (s.now < s.due) Set("tick") else Set("sync")
    val moves = fair.map(e => advance(s,e)).exclude(Set(s))
    rank(s) == 0 or moves.size() > 0 and moves.forall(t => t.writes == s.writes and rank(t) < rank(s))
  }
  pure val pending = advance(agy,"setAlias")
  pure val prepared = synchronize(pending)
  pure val flight = invoke(prepared)
  pure val mutated = execute(flight,"mutate")
  pure val lostResult = path(mutated,["lost","reply"])
  pure val failedPart = path(flight,["partial","reply"])
  pure val mismatch = path(flight,["unchanged","reply"])
  // 旧磁盘没有 canonical ID。两种存量分别是已转未知和提交标记未结，宿主均已收到选择。
  pure def legacy(aliasSubmitted: bool,actual: Profile): State =
    { ...lostResult, status: if (aliasSubmitted) "pending" else "unknown", submitting: aliasSubmitted,
      code: if (aliasSubmitted) "" else lostResult.code, unknownAt: if (aliasSubmitted) -1 else lostResult.unknownAt,
      actual: actual, catalog: "missing", resolved: empty }
  pure val states = Set(agy,pending,prepared,flight,mutated,lostResult,failedPart,mismatch,
    legacy(true,prior),legacy(false,desired),advance(prepared,"busy"),advance(flight,"lost"),
    path(pending,["takeover","userChange","return","resumeAcp","takeover"]),path(agy,["takeover","userChange","reset"]),
    advance(flight,"disable"),advance(mutated,"setLater"),advance(mutated,"restart"),advance(flight,"leave"),
    advance(flight,"issuerLeave"),advance(mutated,"ownerUser"),advance(agy,"takeover"),
    path(flight,["lost","partial","reply","tick","sync"]),path(flight,["mutate","disable","reply","enable","sync"]),
    path(flight,["lost","reply","restart"]),path(pending,["missing","sync"]),path(agy,["takeover","userChange","return"]))
  var book: State
  var state: View
  var event: str
  action init(host: str): bool = all { book' = initial(host), state' = project(initial(host)), event' = host }
  action oldAlias = all { book' = legacy(false,desired), state' = project(legacy(false,desired)), event' = "legacyAlias" }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }

  run boundariesTest = init("agy").expect(states.forall(s => events.forall(e => legal(s,e))) and
    hosts.forall(host => {
      val s = advance(initial(host),"set")
      val t = path(s,["sync","invoke","mutate","reply"])
      if (host == "claudeNative") s == initial(host) and t.writes == 0
      else t.writes == 1 and t.reported == desired and t.status == "applied"
    }))
  run serializationTest = init("agy").expect(changing.forall(h => {
    val s = path(initial(h),["set","sync","invoke","setLater","sync","invoke"])
    val updated = path(s,["mutate","reply","sync","sync","invoke","mutate","reply"])
    val reset = path(s,["reset","mutate","reply","sync","sync","invoke"])
    and {
      s.writes == 1, s.intent.wanted == desired, s.queued.wanted == later, s.submitting,
      updated.writes == 2, updated.reported == later, updated.issued.size() == 2, updated.queued == none,
      reset.writes == 1, reset.reported == desired, reset.intent == none,
    }
  }))
  run interruptionTest = init("agy").expect(changing.forall(h => cuts.forall(c => {
    val selected = path(initial(h),["set","sync"])
    val before = advance(selected,c)
    val sent = path(selected,["invoke",c])
    val applied = path(sent,["mutate","reply"])
    val unchanged = path(sent,["unchanged","reply"])
    and {
      progress(sent), progress(execute(sent,"mutate")), progress(applied), progress(synchronize(applied)),
      Set(before,unchanged,applied).forall(s => {
        val t = path(s,["sync","read","sync","invoke"])
        t.writes == s.writes and not(t.submitting) and t.status == (if (s.actual == desired) "applied" else "failed")
      }),
    }
  })))
  run lifecycleTest = init("agy").expect(barriers.union(Set("takeover","endpoint")).forall(e => {
    val blocked = advance(prepared,e)
    val ack = path(mutated,[e,"reply"])
    val back = path(ack,["enable","resume","idle","clear","return","resumeAcp","tick","sync","read","sync","invoke"])
    and {
      invoke(blocked).writes == 0, ack.submitting, ack.writes == 1, ack.failedAt == -1,
      back.writes == 1, back.status == "applied", not(back.submitting), back.reported == desired,
    }
  }))
  run unsentTest = init("agy").expect(changing.forall(h => barriers.forall(e => {
    val selected = path(initial(h),["set","sync",e])
    val canceled = advance(selected,"invoke")
    val resumed = path(canceled,["idle","clear","resume","enable","sync","invoke","mutate","reply"])
    val interrupted = path(selected,["restart","idle","clear","resume","enable","sync","read"])
    and {
      canceled.status == "pending", not(canceled.submitting), canceled.writes == 0,
      resumed.writes == 1, resumed.status == "applied", resumed.reported == desired,
      interrupted.writes == 0, interrupted.status == "failed", not(interrupted.submitting),
    }
  })))
  run missingReplyTest = init("agy").expect(changing.forall(h => cuts.forall(c => {
    val call = path(initial(h),["set","sync","invoke"])
    val outcomes = if (h == "agy") results else results.exclude(Set("partial"))
    outcomes.forall(e => Set([e,"lost",c],["lost",e,c],["lost",c,e],[e,c],[c,e]).forall(schedule => {
      val arrived = path(call,schedule)
      val requested = path(arrived,["prepare","tick","sync"])
      val delivered = path(requested,["read","dispatch"])
      and {
        arrived.wire == free, arrived.writes == 1, needsRead(arrived), progress(arrived),
        requested.stage == "read", project(requested).waitingForHost,
        delivered.sends == 1, delivered.writes == 1, delivered.checks == 1,
        not(delivered.submitting or project(delivered).waitingForHost),
        delivered.status == (if (e == "mutate") "applied" else "failed"),
      }
    }))
  })))
  run revokeTest = init("codex").expect(changing.forall(h => revocations.forall(e => {
    val activeCall = path(initial(h),["set","sync","invoke"])
    val revoked = path(activeCall,["setLater",e,"mutate","reply"])
    val rejoined = path(revoked,["rejoin","issuerJoin","ownerManaged","sync","read","sync","invoke"])
    and {
      revoked.evidence == activeCall.intent.id, revoked.queued == none, not(revoked.warning or revoked.submitting),
      rejoined.checks == 1, rejoined.writes == 1, rejoined.evidence == 0,
      rejoined.reported == (if (e == "switch") prior else desired),
      rejoined.verified == rejoined.scope, rejoined.status != "pending",
      not(authorized(rejoined,activeCall.intent)),
    }
  })))
  run takeoverTest = init("agy").expect(hosts.forall(h => {
    val fresh = initial(h)
    val selected = advance(fresh,"set")
    Set(fresh,selected,path(selected,["sync","invoke","reject","reply"])).forall(s => {
      val foreground = path(s,["takeover","userChange"])
      val returned = path(foreground,["return","resumeAcp","sync","read"])
      val newer = path(foreground,["setLater","return","resumeAcp","sync","read"])
      and {
        returned.status == "applied", returned.reported == edited, returned.intent.wanted == edited,
        not(returned.warning), returned.writes == s.writes,
        (h != "claudeNative") implies (newer.status == "pending" and newer.intent.wanted == later),
      }
    })
  }) and path(lostResult,["takeover","userChange","return","resumeAcp","sync","read"]).intent.wanted == edited)
  run consecutiveReturnsTest = init("agy").expect(hosts.forall(h => cuts.forall(c => {
    val touched = path(initial(h),["setLater","takeover","userChange"])
    val reset = path(touched,["reset",c,"return","resumeAcp","sync","read","sync","invoke"])
    val repeated = path(touched,["return",c,"resumeAcp","takeover","return","resumeAcp","sync","read","sync","invoke"])
    val newer = path(touched,["reset","userChange","return","resumeAcp","sync","read"])
    and {
      reset.intent == none, reset.status == "", reset.last == none, reset.reported == edited, reset.writes == 0,
      repeated.intent.wanted == edited, repeated.reported == edited, repeated.writes == 0, not(repeated.warning),
      newer.intent.wanted == edited, newer.intent.id > touched.change.id,
    }
  })))
  run successorTest = init("agy").expect(Set(pending,lostResult,agy,legacy(true,desired)).forall(s => cuts.forall(c => {
    val closed = path(s,["takeover","userChange","return",c])
    val adopted = path(closed,["resumeAcp","sync","read","sync","invoke"])
    val selected = path(closed,["setLater","resumeAcp","sync","read","sync","sync","invoke","mutate","reply"])
    val unrelated = path(closed,["endpoint","resumeAcp","sync","read"])
    and {
      project(closed).awaitingAcp, synchronize(closed) == closed,
      invalidRoutes.forall(e => advance(closed,e) == closed),
      adopted.intent.wanted == edited, adopted.reported == edited, adopted.writes == s.writes,
      adopted.scope.endpoint == s.scope.endpoint+1, not(adopted.warning or adopted.submitting),
      selected.status == "applied", selected.writes == s.writes+1, selected.reported == later,
      unrelated.intent.wanted != edited, path(closed,["resumeDefaults","sync","read"]).intent.wanted != edited,
      Set("leave","archive","switch","ownerUser").forall(e => {
        val changed = path(closed,[e,"rejoin","ownerManaged","resumeAcp","sync","read"])
        changed.transfer == noTransfer and changed.intent.wanted != edited
      }),
    }
  })))
  run supersedeTest = init("agy").expect(Set(true,false).forall(marked => Set(prior,desired).forall(actual =>
    Set("missing","ambiguous").forall(catalog => Set("setLater","reset").forall(cmd => {
      val old = legacy(marked,actual)
      val check = path(old,["upgrade",catalog,cmd,"tick","sync"])
      val incomplete = path(check,["cached","tick","sync","incomplete"])
      val selected = path(incomplete,["tick","sync","read"])
      val settled = path(selected,["sync","invoke","mutate","reply"])
      and {
        incomplete.intent == old.intent, incomplete.status == old.status, incomplete.writes == old.writes,
        selected.reported == actual, selected.queued == none, not(selected.submitting or selected.warning),
        selected.writes == old.writes, selected.intent.wanted == commands.get(cmd),
        if (cmd == "reset") settled.writes == old.writes and settled.reported == actual and settled.intent == none
        else settled.writes == old.writes+1 and settled.reported == later,
        revocations.forall(e => path(check,[e,"read","rejoin","issuerJoin","ownerManaged","tick","sync","read","sync","invoke"]).writes == old.writes),
      }
    })))))
  run oldAliasesTest = init("agy").expect(Set(true,false).forall(marked => Set(prior,desired).forall(actual => {
    val old = legacy(marked,actual)
    val missing = path(old,["upgrade","tick","sync","read","prepare","dispatch","turnDone"])
    val ambiguous = path(missing,["ambiguous","tick","sync","read"])
    val verified = path(ambiguous,["unique","tick","sync","read","sync","invoke"])
    and {
      missing.sends == 1, Set(missing,ambiguous).forall(s =>
        s.status == old.status and s.unknownAt == old.unknownAt and s.submitting == marked and not(s.warning)),
      verified.writes == old.writes, verified.reported == actual, not(verified.warning or verified.submitting),
      verified.status == (if (actual == desired) "applied" else "failed"),
    }
  })))
  run aliasTest = init("agy").expect({
    val absent = path(agy,["missing","setAlias","sync"])
    val restored = path(absent,["ambiguous","sync","unique","sync","invoke","mutate","reply"])
    val mismatched = path(mismatch,["hostMatch","observed"])
    and {
      absent.code == "catalog_miss", absent.writes == 0, restored.writes == 1, restored.reported == desired,
      mismatch.warning, not(mismatched.warning), advance(lostResult,"observed").status == "applied",
      path(absent,["unique","hostMatch","observed"]).code == "catalog_miss",
      path(failedPart,["hostMatch","observed","endpoint","sync","read"]).code == "agy_profile_unapplied",
      not(path(mismatched,["setLater","issuerLeave","issuerJoin","missing","sync","read","endpoint","sync","read"]).warning),
      path(lostResult,["missing","tick","sync","read"]).status == "applied",
      Set("sync","observed","get","status").forall(e => {
        val failedAgain = path(failedPart,["tick",e])
        failedAgain.status == "failed" and failedAgain.code == "agy_profile_unapplied" and
          failedAgain.reported == partial and failedAgain.failedAt == failedPart.failedAt
      }),
      not(path(mismatch,["setLater","issuerLeave"]).warning),
    }
  })
  run readbackTest = init("agy").expect(Set("mutate","unchanged","partial").forall(e => {
    val unknown = path(agy,["setAlias","quiet","sync","invoke",e,"lost","reply"])
    val waiting = path(unknown,["early","sync"])
    val first = path(waiting,["ms","sync","incomplete","sync"])
    val second = path(first,["tick","sync","readFailed","sync"])
    val finalState = path(second,["tick","sync","read"])
    and {
      code(unknown) == "", unknown.unknownAt == 300000, progress(waiting), progress(first),
      waiting.checks == 0, first.checks == 1, second.checks == 2, second.unknownAt == unknown.unknownAt,
      finalState.status == (if (e == "mutate") "applied" else "failed"),
      not(finalState.warning or finalState.submitting), finalState.writes == 1, finalState.checks == 3,
    }
  }))
  run deliveryTest = init("agy").expect({
    val joined = path(flight,["prepare","sync","dispatch"])
    val done = path(joined,["mutate","reply","dispatch"])
    and {
      joined.sends == 0, joined.preparing, joined.writes == 1, done.sends == 1,
      barriers.union(cuts).union(revocations).union(Set("takeover","endpoint")).forall(e => {
        val revoked = path(joined,[e,"mutate","reply","enable","resume","clear","idle","return","dispatch"])
        revoked.sends == 0 and not(revoked.preparing)
      }),
      Set(pending,lostResult,failedPart,mismatch).forall(s => path(s,["prepare","dispatch"]).sends == 1),
    }
  })
  run observationTest = init("agy").expect(cuts.forall(c => {
    val waiting = path(lostResult,[c,"tick","sync","cached"])
    val response = path(waiting,["tick","sync","read"])
    val changed = path(flight,["takeover","userChange","return","mutate","reply","resumeAcp","sync","read"])
    val stale = path(agy,["takeover","userChange","return","endpoint","sync","read"])
    val guarded = path(agy,["takeover","userChange","issuerLeave","issuerJoin","setLater","sync","invoke"])
    and {
      waiting.status == "unknown", waiting.reported == prior, waiting.actual == desired, waiting.writes == 1,
      response.status == "applied", response.reported == desired, response.writes == 1,
      changed.intent.wanted == alias, changed.reported == desired, not(changed.warning or changed.submitting),
      stale.intent.wanted == prior, stale.warning,
      guarded.foreground, guarded.writes == 0, guarded.queued.wanted == later,
    }
  }))
  run counterexampleTest = init("agy").expect({
    val stale = { ...flight, submitting: false, intent: { ...flight.intent, id: 99, wanted: later } }
    val oldContext = path(flight,["leave","mutate","reply","rejoin"])
    and {
      stale.intent.id != stale.wire.id, advance(flight,"setLater").intent == flight.intent,
      oldContext.scope.endpoint == oldContext.verified.endpoint, oldContext.verified != oldContext.scope, needsRead(oldContext),
      lostResult.intent.wanted != lostResult.actual, resolve(lostResult.intent.wanted,lostResult.catalog) == lostResult.actual,
    }
  })

  run serializedReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("setLater")).then(take("sync")).then(take("invoke")).then(take("prepare")).then(take("dispatch"))
    .expect(state.writes == 1 and state.sends == 0 and state.queued and state.submitting)
    .then(take("mutate")).then(take("reply")).then(take("dispatch")).then(take("turnDone"))
    .then(take("sync")).then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.writes == 2 and state.sends == 1 and state.effective == later)
  run writeCutReplayTest = init("codex").then(take("set")).then(take("sync")).then(take("handoff"))
    .then(take("sync")).then(take("read")).then(take("sync")).then(take("invoke"))
    .expect(state.writes == 0 and state.status == "failed" and not(state.deliveryHeld))
  run unsentReplayTest = init("agy").then(take("set")).then(take("sync")).then(take("busy"))
    .then(take("invoke")).expect(not(state.submitting) and state.status == "pending" and state.writes == 0)
    .then(take("idle")).then(take("sync")).then(take("read")).then(take("invoke"))
    .then(take("mutate")).then(take("reply")).expect(state.writes == 1 and state.status == "applied")
  run missingReplyReplayTest = init("agy").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("mutate")).then(take("lost")).then(take("restart")).then(take("prepare"))
    .then(take("tick")).then(take("sync")).expect(state.waitingForHost)
    .then(take("read")).then(take("dispatch")).expect(state.writes == 1 and state.sends == 1 and state.effective == desired)
  run delayedCompletionReplayTest = init("codex").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("lost")).then(take("handoff")).then(take("prepare")).then(take("dispatch"))
    .expect(state.waitingForHost and state.sends == 0).then(take("mutate")).then(take("sync"))
    .then(take("read")).then(take("dispatch")).expect(state.writes == 1 and state.sends == 1)
  run acknowledgementReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("mutate")).then(take("disable")).then(take("reply")).expect(state.submitting)
    .then(take("restart")).then(take("enable")).then(take("sync")).then(take("read"))
    .expect(state.writes == 1 and state.status == "applied" and state.code == "")
  run pendingReplayTest = init("claudeChild").then(take("busy")).then(take("set")).then(take("sync"))
    .then(take("quiet")).expect(state.code == "profile_pending" and not(state.deliveryHeld))
    .then(take("idle")).then(take("sync")).then(take("preSendBusy")).then(take("sync")).then(take("invoke"))
    .then(take("restart")).then(take("mutate")).then(take("reply")).then(take("sync")).then(take("read"))
    .expect(state.writes == 1 and state.effective == desired)
  run aliasReplayTest = init("agy").then(take("setAlias")).then(take("quiet")).then(take("sync"))
    .then(take("invoke")).then(take("mutate")).then(take("lost")).then(take("reply")).then(take("upgrade"))
    .expect(state.status == "unknown" and state.unknownAt == 300000 and state.code == "")
    .then(take("early")).then(take("sync")).expect(state.reads == 0).then(take("ms"))
    .then(take("sync")).then(take("readFailed")).then(take("sync")).then(take("quiet"))
    .expect(state.reads == 1 and state.code == "AGY_PROFILE_UNKNOWN")
    .then(take("sync")).then(take("read")).expect(state.code == "" and state.effective == desired and state.writes == 1)
  run cachedReplayTest = init("agy").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("mutate")).then(take("lost")).then(take("reply")).then(take("tick")).then(take("sync"))
    .then(take("cached")).expect(state.status == "unknown" and state.effective == prior)
    .then(take("tick")).then(take("sync")).then(take("read")).expect(state.status == "applied" and state.effective == desired)
  run oldAliasReplayTest = oldAlias.then(take("upgrade")).then(take("tick")).then(take("sync")).then(take("read"))
    .then(take("ambiguous")).then(take("tick")).then(take("sync")).then(take("read")).expect(state.status == "unknown")
    .then(take("unique")).then(take("tick")).then(take("sync")).then(take("read"))
    .expect(state.writes == 1 and state.status == "applied" and state.effective == desired)
  run overwrittenReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("takeover")).then(take("userChange")).then(take("return")).then(take("mutate")).then(take("reply"))
    .then(take("resumeAcp")).then(take("sync")).then(take("read")).expect(state.effective == desired and state.requested == alias)
  run supersedeReplayTest = oldAlias.then(take("upgrade")).then(take("setLater")).then(take("tick"))
    .then(take("sync")).then(take("cached")).expect(state.status == "unknown" and state.queued)
    .then(take("tick")).then(take("sync")).then(take("read")).expect(state.requested == later and state.writes == 1)
    .then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.effective == later and state.writes == 2)
  run resetLegacyReplayTest = oldAlias.then(take("upgrade")).then(take("ambiguous")).then(take("reset"))
    .then(take("tick")).then(take("sync")).then(take("read")).expect(state.requested == empty and state.effective == desired)
  run priorReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("lost")).then(take("unchanged")).then(take("reply")).then(take("tick"))
    .then(take("sync")).then(take("read")).expect(state.status == "failed" and state.effective == prior)
    .then(take("prepare")).then(take("dispatch")).expect(state.sends == 1 and state.writes == 1)
  run partialReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("partial")).then(take("reply")).then(take("tick")).then(take("sync")).then(take("observed"))
    .expect(state.code == "agy_profile_unapplied" and state.effective == partial)
    .then(take("quiet")).expect(state.status == "failed" and state.code == "")
  run catalogReplayTest = init("agy").then(take("missing")).then(take("setAlias")).then(take("sync"))
    .then(take("ambiguous")).then(take("sync")).expect(state.writes == 0 and state.status == "failed")
    .then(take("unique")).then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.writes == 1 and state.effective == desired and state.code == "")
  run targetReplayTest = init("codex").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("leave")).then(take("mutate")).then(take("rejoin")).then(take("reply"))
    .expect(state.requested == prior and state.effective == prior).then(take("sync")).then(take("read"))
    .expect(state.writes == 1 and state.requested == prior and state.effective == desired and state.code == "")
  run issuerReplayTest = init("agy").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("setLater")).then(take("issuerLeave")).then(take("issuerJoin")).then(take("mutate"))
    .then(take("reply")).then(take("sync")).then(take("read")).then(take("sync")).then(take("invoke"))
    .expect(state.writes == 1 and not(state.queued) and state.effective == desired)
  run ownershipReplayTest = init("claudeChild").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("ownerUser")).then(take("setLater")).then(take("mutate")).then(take("reply"))
    .then(take("restart")).then(take("sync")).expect(state.status == "" and state.code == "" and state.writes == 1)
  run staleReadReplayTest = init("codex").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("mutate")).then(take("restart")).then(take("reply")).then(take("sync")).then(take("endpoint"))
    .then(take("read")).expect(state.submitting).then(take("tick")).then(take("sync")).then(take("read"))
    .expect(state.writes == 1 and state.reads == 2 and state.status == "applied")
  run nativeReturnReplayTest = init("claudeNative").then(take("set")).expect(state.requested == prior)
    .then(take("takeover")).then(take("userChange")).then(take("return")).then(take("sync")).then(take("read"))
    .expect(state.effective == edited and state.requested == edited and state.writes == 0)
  run resetReplayTest = init("agy").then(take("takeover")).then(take("userChange")).then(take("reset"))
    .then(take("return")).then(take("resumeAcp")).then(take("sync")).then(take("read"))
    .expect(state.effective == edited and state.requested == empty and state.status == "")
  run consecutiveReturnsReplayTest = init("codex").then(take("setLater")).then(take("takeover")).then(take("userChange"))
    .then(take("return")).then(take("takeover")).then(take("return")).then(take("sync")).then(take("read"))
    .then(take("sync")).then(take("invoke")).expect(state.writes == 0 and state.requested == edited and state.effective == edited)
  run agyReturnReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("lost")).then(take("mutate")).then(take("reply")).then(take("takeover")).then(take("userChange"))
    .then(take("return")).then(take("handoff")).then(take("foreignRoot")).then(take("oldLease"))
    .then(take("sync")).expect(state.awaitingAcp and state.reads == 0)
    .then(take("resumeAcp")).then(take("sync")).then(take("read"))
    .expect(state.generation == 2 and state.requested == edited and state.code == "")
  run agyChoiceReplayTest = init("agy").then(take("set")).then(take("takeover")).then(take("userChange"))
    .then(take("return")).then(take("setLater")).then(take("resumeAcp")).then(take("sync")).then(take("read"))
    .then(take("sync")).then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.requested == later and state.writes == 1)
  run laterSelectionReplayTest = init("codex").then(take("takeover")).then(take("userChange")).then(take("setLater"))
    .then(take("return")).then(take("sync")).then(take("read")).expect(state.requested == later and state.status == "pending")
    .then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply")).expect(state.effective == later)
  run warningReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("unchanged")).then(take("reply")).expect(state.code == "verification")
    .then(take("hostMatch")).then(take("observed")).expect(state.code == "")
    .then(take("setLater")).then(take("archive")).then(take("rejoin")).then(take("sync")).then(take("read"))
    .expect(state.code == "" and state.requested == alias)
}
