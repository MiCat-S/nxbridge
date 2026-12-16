module imageRecovery {
  // 固定一位 Codex 收件人、一条原生会话、一轮和一组模型/服务。通知只观察同一失败事实的一个接收人。
  // 重连会换代。旧代次不能再登记或结算图片，但已确认的拒图属于原会话。
  // 同一轮的原生失败可能先于注入续跑的回执。任何一项缺失都不能暂停图片。
  type Receipt = { route: str, pixels: str, continuation: str, turn: str, paused: bool, claimed: bool, notices: int, logs: str }
  pure val initial = { route: "current", pixels: "none", continuation: "none", turn: "observing", paused: false, claimed: false, notices: 0, logs: "fresh" }
  pure val imageErrors = Set("badRequest","unsupported")
  pure val exposure = Set("injected","mcp")
  // 提交后取消的是再试资格。原生轮次尚未核实，不能抹去已交给宿主的图片，也不能再请求一次续跑。
  pure val reads = Set("readFailure","readRefusal")
  pure val receipts = reads.union(Set("injected"))
  pure val lateLogs = Set("pausedLog","archivedLog")
  pure def watching(s: Receipt): bool =
    s.route == "current" and s.turn == "failed" and exposure.contains(s.pixels) and s.logs != "expired"
  // 提交前确定失败时原通知仍在等待队列，不消耗准入名额。
  pure val ignored = Set("retrying","wrongTurn","foreignScope","references","disconnected","preSubmit")
  // 一轮失败向一名收件人只有一次通知。已准入的普通失败也占用名额，迟到的拒图证据只更新状态。
  // notices 仅统计明确说明桥接图片已暂停的通知。提交结果未知时按已占用处理。
  pure val admitted = Set("admit","uncertain")
  pure val events = imageErrors.union(exposure).union(ignored).union(admitted).union(reads).union(lateLogs)
    .union(Set("generic","mixedScope","next","restart","reconnect","newSession","submit","cancel","silence"))
  pure def observe(s: Receipt, e: str): Receipt = {
    if (s.route == "other") s
    else if (e == "newSession") { ...s, route: "other", turn: "retired", paused: false }
    else if (e == "next") { ...s, turn: "retired" }
    else if (s.turn == "retired") s
    else if (e == "reconnect") { ...s, route: "rebound", turn: "observing" }
    // 已经结算的暂停和提交记录可从存储恢复。仍需从宿主确认当前失败轮次，不能用旧暂停推断当前状态。
    else if (e == "restart") { ...s, turn: "observing" }
    // 同轮失败先于回执时，后续读取仍能确认续跑并补充拒图原因，普通失败不能降级已知拒图。
    // 原生回执仅确认直注图片。此期间 MCP 已交付的其他模型或服务的图片也要一起核对。
    else if (receipts.contains(e)) {
      val confirmed = s.route == "current" and (e == "injected" or s.continuation != "none")
      val pixels = if (confirmed and s.pixels == "none") "injected" else s.pixels
      val turn = if (e == "injected") s.turn else if (e == "readRefusal" or s.paused or s.turn == "refused") "refused" else "failed"
      { ...s, pixels: pixels, continuation: if (confirmed) "none" else s.continuation, turn: turn,
        paused: s.paused or (s.route == "current" and turn == "refused" and exposure.contains(pixels)) }
    }
    else if (e == "submit" and s.route == "current" and s.pixels == "none" and s.continuation == "none" and s.turn == "observing")
      { ...s, continuation: "submitted" }
    else if (e == "cancel" and s.continuation == "submitted") { ...s, continuation: "cancelled" }
    // silence 表示完整的观察期限已过去。即便期间重启或反复读取，也不能为同轮重置时限。
    else if (e == "silence" and s.logs == "pending") { ...s, logs: "expired" }
    else if (lateLogs.contains(e) and watching(s)) { ...s, paused: true, turn: "refused" }
    // 同轮返回过不同模型或服务的图片，无法认定本次被拒绝的是哪一条线路。
    else if (e == "mixedScope" and s.route == "current" and not(s.paused) and exposure.contains(s.pixels)) { ...s, pixels: "ambiguous" }
    else if (e == "mcp" and s.route == "current" and s.pixels == "none")
      { ...s, pixels: e, paused: s.turn == "refused" }
    // 同轮普通失败后，原生日志或更完整的快照仍可能补全拒图原因。
    else if (imageErrors.contains(e) and s.turn != "refused")
      { ...s, turn: "refused", paused: s.paused or (s.route == "current" and exposure.contains(s.pixels)) }
    else if (e == "generic" and s.turn == "observing") { ...s, turn: if (s.paused) "refused" else "failed" }
    else if (admitted.contains(e) and s.turn != "observing" and not(s.claimed))
      { ...s, claimed: true, notices: if (s.paused) s.notices + 1 else s.notices }
    else s
  }
  pure def advance(s: Receipt, e: str): Receipt = {
    val t = observe(s,e)
    if (t.logs == "fresh" and watching(t)) { ...t, logs: "pending" } else t
  }

  // 以下是上游边界反例，不是新增的原生操作。mcpFirst 为首次取件，其余正文在两轮之间落盘。
  // Codex 0.170 的分页 lastTurnId 截到上一轮的终态，传统模式截到下一轮开始。
  // beforeTurnId 保留轮间记录。若图片也在轮间注入，就不能单独删除它。
  pure val cuts = Set("throughPaginated","throughLegacy","before")
  pure def retained(p: str, cut: str): { text: bool, pixels: bool } = {
    val text = p != "mcpFirst" and cut != "throughPaginated"
    { text: text, pixels: text and p == "injected" }
  }
  // 即使检查时最后一轮只有授权的读图调用，检查与宿主提交之间仍可能有原生写入。
  // 回撤会删除这些新记录。分叉不删原会话，但改绑后续跑的成员也看不到它们。
  pure val tails = Set("none","user","native")
  pure def preservesWork(p: str, cut: str, extra: str): bool = {
    val kept = retained(p,cut)
    kept.text and not(kept.pixels) and extra == "none"
  }
  run missingProofTest = init.expect(and {
    preservesWork("mcp","before","none"),
    not(preservesWork("mcp","throughPaginated","none")),
    cuts.forall(cut => not(preservesWork("injected",cut,"none"))),
    cuts.forall(cut => not(preservesWork("mcpFirst",cut,"none"))),
    exposure.forall(p => cuts.forall(cut => not(tails.forall(extra => preservesWork(p,cut,extra))))),
  })

  // 只判定当前暂停是否约束后续读取。其他门槛（如共享的服务能力探测）仍须独立通过。
  pure def blocked(s: Receipt, sameModel: bool, sameProvider: bool): bool =
    s.paused and s.route != "other" and sameModel and sameProvider
  pure def legal(s: Receipt, e: str): bool = {
    val t = advance(s,e)
    val active = s.route != "other" and s.turn != "retired"
    val live = s.route == "current" and active
    val reconciled = live and receipts.contains(e) and s.continuation != "none"
    val matched = live and ((exposure.contains(e) and s.turn == "refused" and s.pixels == "none") or
      (imageErrors.contains(e) and exposure.contains(s.pixels)) or
      (e == "readRefusal" and exposure.contains(s.pixels)) or
      (reconciled and s.pixels == "none" and (e == "readRefusal" or s.turn == "refused")) or
      (lateLogs.contains(e) and watching(s)))
    val claim = active and Set("failed","refused").contains(s.turn) and admitted.contains(e) and not(s.claimed)
    and {
      (ignored.contains(e) or s.route == "other") implies t == s,
      (not(s.paused) and t.paused) == (not(s.paused) and matched),
      (s.paused and e != "newSession") implies t.paused,
      t.paused implies (t.route != "other" and exposure.contains(t.pixels) and t.turn != "failed"),
      (not(live) and e != "cancel") implies t.pixels == s.pixels,
      reconciled implies (t.continuation == "none" and t.pixels != "none"),
      (s.continuation == "cancelled" and not(reconciled)) implies t.continuation == "cancelled",
      (active and e == "silence" and s.logs == "pending") implies t.logs == "expired",
      (s.logs == "expired") implies (t.logs == "expired" and (lateLogs.contains(e) implies t == s)),
      (active and (s.paused or s.turn == "refused") and reads.contains(e)) implies t.turn == "refused",
      blocked(t,true,true) == t.paused,
      not(blocked(t,false,true) or blocked(t,true,false)),
      t.claimed == (s.claimed or claim),
      (t.notices > s.notices) == (claim and s.paused and s.turn == "refused"),
      t.notices >= s.notices and t.notices <= 1,
    }
  }
  pure def extend(xs: Set[Receipt]): Set[Receipt] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(12).fold(Set(initial),(xs,_) => extend(xs))
  var state: Receipt
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and
    reachable.forall(s => events.forall(e => legal(s,e))) and
    events.exclude(ignored).forall(e => reachable.exists(s => advance(s,e) != s)) and
    exposure.forall(p => reachable.exists(s => s.pixels == p and s.paused and s.notices == 1)))
  run isolatedReplayTest = init.then(take("mcp")).then(take("retrying")).then(take("badRequest"))
    .then(take("admit")).then(take("restart")).then(take("generic")).then(take("admit")).then(take("reconnect"))
    .then(take("readFailure")).then(take("admit")).then(take("newSession"))
  run reboundReplayTest = init.then(take("mcp")).then(take("badRequest")).then(take("reconnect"))
    .then(take("readRefusal")).then(take("uncertain")).then(take("restart")).then(take("readFailure")).then(take("admit"))
  run cancelledReplayTest = init.then(take("submit")).then(take("cancel")).then(take("restart"))
    .then(take("readRefusal")).then(take("admit")).then(take("reconnect")).then(take("readRefusal")).then(take("admit"))
  run startupReplayTest = init.then(take("submit")).then(take("restart")).then(take("readFailure"))
    .then(take("badRequest")).then(take("admit"))
  run pausedReplayTest = init.then(take("mcp")).then(take("generic")).then(take("pausedLog"))
  run archivedReplayTest = init.then(take("mcp")).then(take("generic")).then(take("archivedLog"))
  run boundedReplayTest = init.then(take("mcp")).then(take("generic")).then(take("readFailure")).then(take("restart"))
    .then(take("readFailure")).then(take("silence")).then(take("pausedLog")).then(take("readRefusal"))
  run receiptAfterErrorReplayTest = init.then(take("submit")).then(take("cancel")).then(take("badRequest"))
    .then(take("readFailure")).then(take("readRefusal")).then(take("admit"))
  run receiptAfterFailureReplayTest = init.then(take("submit")).then(take("cancel")).then(take("generic"))
    .then(take("injected")).then(take("readRefusal")).then(take("admit"))
  run cancelledRefusalReplayTest = init.then(take("submit")).then(take("cancel")).then(take("badRequest"))
    .then(take("readRefusal")).then(take("admit"))
  run mixedReceiptReplayTest = init.then(take("submit")).then(take("mcp")).then(take("mixedScope"))
    .then(take("readRefusal")).then(take("admit"))
  run laterReadReplayTest = init.then(take("mcp")).then(take("generic")).then(take("readRefusal")).then(take("admit"))
  run genericCreditReplayTest = init.then(take("mcp")).then(take("generic")).then(take("uncertain"))
    .then(take("reconnect")).then(take("readFailure")).then(take("admit"))
  run lateReceiptReplayTest = init.then(take("unsupported")).then(take("generic")).then(take("injected")).then(take("unsupported"))
    .then(take("preSubmit")).then(take("uncertain")).then(take("admit")).then(take("next"))
  run generationReplayTest = init.then(take("injected")).then(take("wrongTurn")).then(take("reconnect"))
    .then(take("readRefusal")).then(take("admit"))
  run unrelatedReplayTest = init.then(take("foreignScope")).then(take("references")).then(take("disconnected")).then(take("badRequest"))
    .then(take("admit")).then(take("next")).then(take("admit"))
  run lateCauseReplayTest = init.then(take("mcp")).then(take("generic")).then(take("unsupported"))
    .then(take("admit")).then(take("generic")).then(take("restart")).then(take("admit"))
  run alreadyClaimedReplayTest = init.then(take("injected")).then(take("generic")).then(take("uncertain"))
    .then(take("badRequest")).then(take("restart")).then(take("generic")).then(take("admit"))
  run earlyNoticeReplayTest = init.then(take("badRequest")).then(take("admit")).then(take("mcp"))
    .then(take("admit")).then(take("reconnect"))
  run unverifiedReplayTest = init.then(take("badRequest")).then(take("restart")).then(take("injected"))
    .then(take("admit")).then(take("unsupported")).then(take("admit"))
  run ambiguousReplayTest = init.then(take("injected")).then(take("mixedScope")).then(take("badRequest"))
    .then(take("mcp")).then(take("admit"))
  run retiredReplayTest = init.then(take("mcp")).then(take("next")).then(take("badRequest")).then(take("admit"))
  run unknownReplayTest = init.then(take("mcp")).then(take("silence")).then(take("generic")).then(take("admit"))
}
