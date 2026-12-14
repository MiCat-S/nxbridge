module topicRelease {
  // 首信已向所有成员公开，有一个未结请求。跟踪下一封原文在两位旁听者处的副本。
  // 释放只改变可领取性。x 的领取和未知结果用同一 attempted 类表示，不能重新放回。
  // quiet 为本话题的静默秒数，age 为最早暂存件的年龄。超过判定阈值后不再增长。
  type Slot = { x:str, y:str, pending:bool, quiet:int, age:int, closed:bool, deadline:int }
  pure val initial = {x:"held",y:"held",pending:true,quiet:0,age:0,closed:false,deadline:90}
  pure val events = Set("followX","leaveY","claimX","stale","tick","withdraw","refuse","senderLeft",
    "broadcast","close","reopen","idle1","idle14","idle15","idle89","idle90","churn299","churn300")
  // 这些事件均指话题内最后一项有效义务结束，部分结清不改变 pending。
  pure val settles = Set("withdraw","refuse","senderLeft")
  pure def release(d: str): str = if (d == "held") "ready" else d
  pure def releaseAll(s: Slot): Slot = { ...s, x:release(s.x), y:release(s.y), deadline:0 }
  pure def held(s: Slot): bool = s.x == "held" or s.y == "held"
  // deadline 是相对于首件暂存时刻的持久预约。所有清偿入口都要及时缩短预约。
  pure def due(s: Slot): bool = s.closed or s.age >= s.deadline
  pure def advance(s: Slot, e: str): Slot = {
    if (e == "followX") { ...s, x:release(s.x) }
    else if (e == "leaveY" and s.y != "gone") { ...s, y:"gone" }
    else if (e == "claimX" and s.x == "ready") { ...s, x:"attempted" }
    else if (settles.contains(e)) { ...s, pending:false, deadline:
      if (s.deadline > s.age-s.quiet+15) s.age-s.quiet+15 else s.deadline }
    else if (e == "close" or e == "broadcast" or (e == "reopen" and s.closed))
      releaseAll({ ...s, closed:e == "close", quiet:0 })
    else if (e == "tick" and due(s)) releaseAll(s)
    else if (not(held(s)) and (s.deadline == 0 or e == "churn299" or e == "churn300")) s
    // 时间事件只推进物理时钟，调度由 tick 执行。churn 代表持续收发，最老原件没有改变。
    else if (e == "churn299" and s.age < 299) { ...s, quiet:0, age:299, deadline:300 }
    else if (e == "churn300") { ...s, quiet:0, age:300, deadline:300 }
    else {
      val time = if (e == "idle1") 1 else if (e == "idle14") 14 else if (e == "idle15") 15 else
                 if (e == "idle89") 89 else if (e == "idle90") 90 else 0
      val age = s.age+time-s.quiet
      if (time <= s.quiet or s.age == 300) s else { ...s, quiet:time, age:if (age > 300) 300 else age }
    }
  }
  pure def legal(s: Slot, e: str): bool = {
    val t = advance(s,e)
    and {
      e == "stale" implies t == s,
      e == "followX" implies (t.y == s.y and t.x != "held"),
      e == "leaveY" implies (t.x == s.x and t.y == "gone"),
      s.x == "attempted" implies t.x == "attempted",
      s.y == "gone" implies t.y == "gone",
      (s.x == "held" and t.x != "held") implies
        (t.x == "ready" and Set("broadcast","close","followX","tick").contains(e)),
      (s.y == "held" and t.y == "ready") implies Set("broadcast","close","tick").contains(e),
      (e == "broadcast" or e == "close" or t.closed) implies not(held(t)),
      (e == "tick" and s.age < 300 and s.quiet < 90 and (s.pending or s.quiet < 15)) implies t == s,
      (e == "tick" and (s.age >= 300 or s.quiet >= 90 or (not(s.pending) and s.quiet >= 15))) implies
        not(held(t)),
      (settles.contains(e) and s.quiet >= 15) implies not(held(advance(t,"tick"))),
      held(t) implies (t.deadline > 0 and t.deadline <= 300),
      (not(held(t)) and e == "tick" and s.age >= s.deadline) implies t.deadline == 0,
      t.age >= s.age,
    }
  }
  // 时间最终到达最老件上限、调度持续运行，即使新活动一直推迟静默点也能放出。
  pure def progress(s: Slot): bool =
    Set("idle90","churn300").forall(e => not(held(advance(advance(s,e),"tick"))))
  pure def extend(xs: Set[Slot]): Set[Slot] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(9).fold(Set(initial),(xs,_) => extend(xs))

  // C56 单独判断是否需要新轮次。领取中只有当前批的已核实副本参与计数。
  // n 为未领副本数，batch 为同批已验证数量，age 分钟按两者中最老的原件计算。
  pure def wakes(ready:bool, n:int, batch:int, age:int): bool =
    ready and n + batch > 0 and (n + batch >= 7 or age >= 30)
  pure val wakeBoundaries = tuples(Set(false,true),0.to(8),0.to(8),Set(0,29,30,31)).forall(((r,n,b,a)) =>
    and {
      (not(r) or n + b == 0) implies not(wakes(r,n,b,a)),
      (a < 30 and n + b < 7) implies not(wakes(r,n,b,a)),
      (r and n + b >= 7) implies wakes(r,n,b,a),
      (r and n + b > 0 and a >= 30) implies wakes(r,n,b,a),
      wakes(r,n,b,a) == wakes(r,n+b,0,a),
    })
  var state: Slot
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(wakeBoundaries and extend(reachable) == reachable and
    reachable.forall(s => progress(s) and events.forall(e => legal(s,e))) and
    events.exclude(Set("stale")).forall(e => reachable.exists(s => advance(s,e) != s)))
  run quietReplayTest = init.then(take("idle14")).then(take("tick")).then(take("idle15"))
    .then(take("tick")).then(take("withdraw")).then(take("tick")).then(take("tick"))
  run refusedReplayTest = init.then(take("refuse")).then(take("idle14")).then(take("tick"))
    .then(take("idle15")).then(take("tick"))
  run leftReplayTest = init.then(take("leaveY")).then(take("senderLeft")).then(take("idle15")).then(take("tick"))
  run pendingReplayTest = init.then(take("idle89")).then(take("tick")).then(take("idle90")).then(take("tick"))
  run churnReplayTest = init.then(take("churn299")).then(take("tick")).then(take("churn300")).then(take("tick"))
  run capReplayTest = init.then(take("churn299")).then(take("tick")).then(take("idle1")).then(take("tick"))
  run followReplayTest = init.then(take("followX")).then(take("claimX")).then(take("stale"))
    .then(take("close")).then(take("reopen")).then(take("tick"))
  run clearedReplayTest = init.then(take("followX")).then(take("leaveY")).then(take("idle90")).then(take("tick"))
  run broadcastReplayTest = init.then(take("broadcast")).then(take("claimX")).then(take("close"))
}
