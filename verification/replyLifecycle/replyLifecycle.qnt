module replyLifecycle {
  // 同一原件的原发件人、两位指定收件人 A/B 和旁听者。状态按成员资格归属，
  // 离开重入后操作旧件与旧回执均无效。旧配对只发给 A，无权向 B 披露。
  // held 代表尚未结束的传输或受保护的祖先引用。它和答复结果分别结算。
  type Slot = { policy: str, topic: str, a: str, b: str, held: bool, aLeft:bool }
  pure val initial = {policy:"empty",topic:"active",a:"none",b:"none",held:false,aLeft:false}
  pure val collected = {policy:"gc",topic:"gone",a:"none",b:"none",held:false,aLeft:false}
  // namedA 对应两成员房间，或多人房只要求 A 作答。legacyTopic 是升房后已有唯一后继话题的旧件。
  pure val policies = Set("any","named","namedA","legacy","legacyTopic")
  pure val legacy = Set("legacy","legacyTopic")
  // wrongTarget 表示显式 resolves 的目标错误，批次整体拒绝。普通跟进但未发给原作者不解债，可重开。
  pure val reject = Set("watch","automatic","wrongTarget","invalidBatch","stale","retry")
  pure val events = policies.union(reject).union(Set("linkA","resolveB","bookA","withdraw",
    "leaveA","refuseB","authorLeft","archive","close","reopen","misdirect","transportDone","trim","age"))

  pure def active(s: Slot): bool = policies.contains(s.policy) and s.topic == "active"
  pure def due(s: Slot): bool = active(s) and (s.a == "open" or s.b == "open")
  pure def answered(s: Slot, first: bool, status: str): Slot = {
    val peer = if (first) s.b else s.a
    val other = if (s.policy == "any" and peer == "open") "peer" else peer
    if (first) { ...s, a:status, b:other } else { ...s, b:status, a:other }
  }
  pure def settle(v: str, result: str): str = if (v == "open") result else v
  pure def advance(s: Slot, e: str): Slot = {
    if (s.policy == "empty" and policies.contains(e))
      {policy:e,topic:"active",a:"open",b:if (legacy.contains(e) or e == "namedA") "none" else "open",held:true,aLeft:false}
    else if (not(policies.contains(s.policy))) s
    else if (e == "transportDone") { ...s, held:false }
    // trim 仅表示数量超额。age 表示历史保留期已过且不存在本模型外的保护引用。
    else if (not(s.held) and (e == "age" or (e == "trim" and not(due(s))))) collected
    else if (s.topic == "gone") s
    else if (e == "authorLeft" or e == "archive") { ...s, topic:"gone" }
    else if (e == "leaveA") { ...s, a:settle(s.a,"left"), aLeft:true }
    else if (e == "refuseB") { ...s, b:settle(s.b,"refused") }
    else if (e == "close" and s.policy != "legacy") { ...s, topic:"closed" }
    else if (e == "reopen" or (e == "misdirect" and not(s.aLeft))) { ...s, topic:"active" }
    // 显式回复同时重开原话题。单独的 resolves 以其指定的原件为准，未关联父件不结清。
    else if (e == "linkA" and not(s.aLeft))
      (if (s.a == "open") answered({ ...s, topic:"active" },true,"answered") else { ...s, topic:"active" })
    // 关闭仅暂停义务。原作者明确撤回时，即使话题在关闭中也不允许在重开后恢复。
    else if (e == "withdraw") { ...s, a:settle(s.a,"withdrawn"), b:settle(s.b,"withdrawn") }
    else if (not(active(s))) s
    else if (e == "resolveB" and s.b == "open") answered(s,false,"answered")
    else if (e == "bookA" and legacy.contains(s.policy) and s.a == "open") answered(s,true,"booked")
    else s
  }

  pure def legal(s: Slot, e: str): bool = {
    val t = advance(s,e)
    and {
      reject.contains(e) implies t == s,
      s.policy == "gc" implies t == s,
      (not(policies.contains(s.policy)) or t == collected) or and {
        t.policy == s.policy,
        (e != "transportDone") implies t.held == s.held,
        s.a != "open" implies t.a == s.a,
        s.b != "open" implies t.b == s.b,
        s.aLeft implies (t.aLeft and t.a != "open"),
        (s.aLeft and Set("bookA","linkA","misdirect").contains(e)) implies t == s,
        s.topic == "gone" implies not(due(t)),
        (e == "close" and s.policy != "legacy") implies not(due(t)),
        (e == "withdraw" and s.topic != "gone") implies (t.a != "open" and t.b != "open"),
        (s.a != "answered" and t.a == "answered") implies
          (e == "linkA" and s.topic != "gone" and s.a == "open"),
        (s.b != "answered" and t.b == "answered") implies
          (e == "resolveB" and active(s) and s.b == "open"),
        (s.a != "booked" and t.a == "booked") implies (legacy.contains(s.policy) and e == "bookA"),
        (legacy.contains(s.policy) or s.policy == "namedA") implies t.b == "none",
        (s.policy == "namedA" and e == "bookA") implies t == s,
        (s.policy == "named" and e == "linkA") implies t.b == s.b,
        (s.policy == "named" and e == "resolveB") implies t.a == s.a,
        s.policy == "any" implies
          (not(t.a == "answered" and t.b == "answered") and
           ((t.a == "answered" or t.b == "answered") implies not(due(t)))),
      },
      (s.held or (e == "trim" and due(s))) implies t != collected,
      (t == collected and s != collected) implies (e == "age" or e == "trim"),
    }
  }
  // 外部传输和引用最终结清、无新操作且执行到期清理时，至多两个有效步骤结束。
  pure def progress(s: Slot): bool =
    (s == initial or advance(advance(s,"transportDone"),"age") == collected) and
    (due(s) implies (not(due(advance(advance(s,"linkA"),"resolveB"))) and
      not(due(advance(s,"withdraw"))) and
      (legacy.contains(s.policy) implies not(due(advance(s,"bookA"))))))
  pure def extend(xs: Set[Slot]): Set[Slot] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(8).fold(Set(initial),(xs,_) => extend(xs))
  var state: Slot
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and
    reachable.forall(s => progress(s) and events.forall(e => legal(s,e))) and
    events.exclude(reject).forall(e => reachable.exists(s => advance(s,e) != s)))
  run anyReplayTest = init.then(take("any")).then(take("wrongTarget")).then(take("misdirect")).then(take("watch"))
    .then(take("invalidBatch")).then(take("resolveB")).then(take("linkA")).then(take("retry"))
    .then(take("age")).then(take("transportDone")).then(take("age"))
  run namedReplayTest = init.then(take("named")).then(take("transportDone")).then(take("trim"))
    .then(take("bookA")).then(take("automatic")).then(take("close")).then(take("linkA"))
    .then(take("withdraw")).then(take("reopen")).then(take("resolveB")).then(take("age"))
  run retiredReplayTest = init.then(take("named")).then(take("leaveA")).then(take("stale"))
    .then(take("resolveB")).then(take("authorLeft")).then(take("transportDone")).then(take("age"))
  run legacyReplayTest = init.then(take("legacy")).then(take("watch")).then(take("transportDone"))
    .then(take("trim")).then(take("bookA")).then(take("archive")).then(take("age"))
  run singleReplayTest = init.then(take("namedA")).then(take("bookA")).then(take("resolveB"))
    .then(take("linkA")).then(take("transportDone")).then(take("age"))
  run continuedReplayTest = init.then(take("legacyTopic")).then(take("close")).then(take("watch"))
    .then(take("reopen")).then(take("bookA")).then(take("transportDone")).then(take("age"))
  run closedWithdrawalReplayTest = init.then(take("named")).then(take("close")).then(take("withdraw"))
    .then(take("reopen")).then(take("linkA")).then(take("transportDone")).then(take("age"))
  run followupReplayTest = init.then(take("named")).then(take("linkA")).then(take("close")).then(take("linkA"))
    .then(take("resolveB")).then(take("transportDone")).then(take("age"))
  run lateMemberReplayTest = init.then(take("named")).then(take("linkA")).then(take("leaveA")).then(take("close"))
    .then(take("linkA")).then(take("misdirect")).then(take("transportDone")).then(take("age"))
}
