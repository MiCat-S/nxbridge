module cooperationTips {
  // 单个成员的钟，适用于任意宿主。work5 是连续采样的五分钟合计，不能用两次相隔五分钟的观测代替。
  // gap 为联系、上次提示以来有效工作分钟数的较小者，默认配置超过 30 分钟后各档等价。
  // 同一原生对话换成员资格只重开静默段。高水位 seen 按千 token 记，压缩后首个用量提供基线。
  // measured 表示最新观测仍达到 seen 档位。输入缩短不撤回已见档位，也不能提前发出该档提示。
  type Clock = { running:bool, gap:int, count:int, seen:int, pending:bool, baseline:bool, measured:bool }
  pure val initial = {running:true,gap:0,count:0,seen:0,pending:false,baseline:false,measured:true}
  pure val efforts = Set("low","medium","high","xhigh","max")
  pure val bands = Set("usageBelow","usage400","usage600","usage850")
  pure val ignored = Set("retry","stale","sleep","watcher","duplicateCompact")
  pure val events = efforts.union(bands).union(ignored).union(Set(
    "work5","pause","restart","ready","received","sent","compact","membership","session"))
  pure def interval(e:str): int =
    if (e == "low") 15 else if (e == "medium") 20 else if (e == "high") 25 else 30
  pure def threshold(e:str): int =
    if (e == "usageBelow") 0 else if (e == "usage400") 400 else if (e == "usage600") 600 else 850
  pure def advance(s:Clock, e:str): Clock = {
    if (e == "session") initial
    else if (e == "membership") { ...s, gap:0, count:0, measured:false }
    else if (e == "pause" or e == "restart") { ...s, running:false }
    else if (e == "ready") { ...s, running:true }
    else if (e == "work5" and s.running and s.gap < 30) { ...s, gap:s.gap+5 }
    else if (e == "received") { ...s, gap:0 }
    else if (e == "sent") { ...s, gap:0, count:0, pending:false }
    else if (e == "compact") { ...s, pending:false, seen:0, baseline:true, measured:false }
    else if (bands.contains(e)) {
      val n = threshold(e)
      if (n < s.seen) { ...s, measured:false }
      else { ...s, seen:n, baseline:false, measured:true, pending:s.pending or (n > s.seen and not(s.baseline)) }
    }
    else if (efforts.contains(e) and s.running and s.gap >= 15) {
      val silence = s.count < 3 and s.gap >= interval(e)
      if (silence or (s.pending and s.measured))
        { ...s, gap:0, count:if (silence) s.count+1 else s.count, pending:s.pending and not(s.measured) }
      else s
    }
    else s
  }
  pure def legal(s:Clock, e:str): bool = {
    val t = advance(s,e)
    and {
      ignored.contains(e) implies t == s,
      e == "restart" implies (t == { ...s,running:false }),
      (not(s.running) and (efforts.contains(e) or e == "work5")) implies t == s,
      e == "received" implies (t.count == s.count and t.gap == 0),
      e == "sent" implies (t.count == 0 and t.gap == 0 and not(t.pending)),
      e == "compact" implies (t.count == s.count and t.gap == s.gap and t.baseline),
      (e != "session" and e != "compact") implies t.seen >= s.seen,
      (s.baseline and bands.contains(e)) implies (not(t.pending) and not(t.baseline)),
      (not(s.pending) and t.pending) implies (bands.contains(e) and t.seen > s.seen and not(s.baseline)),
      (bands.contains(e) and threshold(e) < s.seen) implies (not(t.measured) and t.pending == s.pending),
      (efforts.contains(e) and not(s.measured)) implies t.pending == s.pending,
      t.count <= 3,
      t.count < s.count implies Set("membership","session","sent").contains(e),
      (e == "membership") implies (s.pending == t.pending and s.seen == t.seen and not(t.measured)),
      (efforts.contains(e) and t != s) implies (
        s.running and s.gap >= 15 and t.gap == 0 and
        ((s.pending and s.measured) or (s.gap >= interval(e) and s.count < 3))),
      (t.count > s.count) implies (efforts.contains(e) and s.gap >= interval(e) and t.count == s.count+1),
      (efforts.contains(e) and s.running and s.gap >= 15 and s.pending and s.measured) implies not(t.pending),
      (efforts.contains(e) and s.running and s.gap >= interval(e) and s.count < 3) implies t.count > s.count,
    }
  }
  // 有可协作的成员、持续工作且宿主提供注入边界时，未达上限的静默段最多再等 30 分钟。
  pure def progress(s:Clock): bool = {
    val after = 1.to(6).fold(advance(s,"ready"),(x,_) => advance(x,"work5"))
    efforts.forall(e =>
      (s.count < 3 implies advance(after,e).count == s.count+1) and
      ((s.pending and s.measured) implies not(advance(after,e).pending)))
  }
  pure def extend(xs:Set[Clock]): Set[Clock] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure def search(xs:Set[Clock], fringe:Set[Clock]): (Set[Clock],Set[Clock]) = {
    val fresh = extend(fringe).exclude(xs)
    (xs.union(fresh),fresh)
  }
  pure val reachable = 1.to(36).fold((Set(initial),Set(initial)),(x,_) => search(x._1,x._2))._1
  var state:Clock
  var event:str
  action init = all { state' = initial, event' = "init" }
  action take(e:str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and
    reachable.forall(s => progress(s) and events.forall(e => legal(s,e))) and
    events.exclude(ignored).forall(e => reachable.exists(s => advance(s,e) != s)))
  run silenceReplayTest = init.then(take("work5")).then(take("pause")).then(take("work5"))
    .then(take("ready")).then(take("work5")).then(take("work5")).then(take("medium")).then(take("low"))
    .then(take("restart")).then(take("work5")).then(take("ready"))
    .then(take("work5")).then(take("received")).then(take("work5")).then(take("retry"))
    .then(take("work5")).then(take("work5")).then(take("work5")).then(take("medium")).then(take("sent"))
  run usageReplayTest = init.then(take("usage400")).then(take("usage600")).then(take("work5"))
    .then(take("work5")).then(take("max")).then(take("work5")).then(take("max"))
    .then(take("usage850")).then(take("membership")).then(take("work5")).then(take("work5"))
    .then(take("work5")).then(take("high")).then(take("usage850")).then(take("high"))
    .then(take("compact")).then(take("usage400")).then(take("duplicateCompact")).then(take("usage600"))
    .then(take("sent")).then(take("session"))
  run shorterReplayTest = init.then(take("usage600")).then(take("usage400"))
    .then(take("work5")).then(take("work5")).then(take("work5")).then(take("max"))
    .then(take("membership")).then(take("work5")).then(take("work5")).then(take("work5")).then(take("low"))
    .then(take("usage600")).then(take("work5")).then(take("work5")).then(take("work5")).then(take("max"))
    .then(take("compact")).then(take("usageBelow")).then(take("usage400"))
    .then(take("work5")).then(take("work5")).then(take("work5")).then(take("max"))
}
