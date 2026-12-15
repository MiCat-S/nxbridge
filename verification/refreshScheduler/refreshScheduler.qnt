// 自动刷新按后台及其当前会话分别记账。delivery 是 refreshDelivery 全组核验未通过。
// tick 是到达五分钟提示门槛，不代表空闲。edge 与 patrol 都能启动检查。
// 公平假设是稳定就绪时巡检持续运行，已开始的读取、提交和停止最终返回。每次对应事件严格减小剩余步数。
// 故障与过期回调留在所属后台，不能占住其他成员。重建时失去提交结果，只凭原进程及原请求证明解除。
// stopped 表示原生停止已提交但尚未完整恢复；只有确认恢复或换会话才可放行。
module refreshScheduler {
  type Session = { phase:str, gate:str, strikes:int, late:bool }
  pure val initial = {phase:"pending",gate:"ready",strikes:0,late:false}
  pure val legacy = initial.with("phase","legacy").with("strikes",3)
  pure val gates = Set("ready","busy","paused","human","queue","delivery","trust","unknown","window","handoff","fault")
  pure val attempts = Set("edge","patrol")
  // legacy 只表示没有在途停止的旧预算。已占用的旧重启仍按原请求核对，不得按版本变化重置。
  pure val legacyHeld = initial.with("phase","uncertain").with("strikes",2)
  pure val events = gates.union(attempts).union(Set("tick","mark","build","legacyUpgrade","clean","read","commit","stop","reject","fail",
    "verified","session","reboot","lost","oldCallback","otherPeer","unsubmitted","intact"))
  pure def pinned(s:Session):bool = s.phase=="stopped" or s.phase=="uncertain"
  pure def eligible(s:Session):bool = s.gate=="ready" and s.strikes<3
  pure def held(s:Session):bool = pinned(s) or s.phase=="committing"
  pure def row(s:Session):str =
    if (s.phase=="done") "none"
    else if (pinned(s)) "held"
    else if (s.strikes==3) "limit"
    else if (s.gate=="trust") "trust"
    else if (not(s.late)) "none"
    else if (s.gate=="ready") "checking" else s.gate
  pure def advance(s:Session,e:str):Session = {
    val queued = s.with("phase","pending")
    if (e=="session" or e=="verified") initial.with("phase","done")
    else if (s.phase=="legacy") { if (e=="legacyUpgrade") initial else s }
    else if (s.phase=="uncertain" and e=="intact" or s.phase=="committing" and e=="reject") queued
    else if ((s.phase=="committing" or s.phase=="uncertain") and e=="unsubmitted") queued.with("strikes",s.strikes+1)
    else if (held(s)) {
      if (gates.contains(e) and s.gate!=e and s.phase!="stopped") s.with("phase","uncertain").with("gate",e)
      else if (s.phase=="committing" and Set("reboot","lost","clean","mark","build").contains(e)) s.with("phase","uncertain")
      else if (s.phase=="committing" and e=="stop") s.with("phase","stopped")
      else s
    }
    else if (e=="mark" or e=="build") {
      if (s.phase=="done" and e!="mark") s else queued.with("strikes",0).with("late",s.late and s.phase!="done")
    }
    else if (s.phase=="done" or e=="clean") initial.with("phase","done")
    else if (e=="tick") s.with("late",true)
    else if (gates.contains(e)) {
      if (s.gate==e) s else queued.with("gate",e)
    }
    else if (e=="reboot" or e=="reject") queued
    else if (e=="fail" and s.phase=="checking") queued.with("strikes",s.strikes+1)
    else if (attempts.contains(e) and s.phase=="pending" and eligible(s)) s.with("phase","reading")
    else if (e=="read" and s.phase=="reading") s.with("phase","checking")
    else if (e=="commit" and s.phase=="checking") s.with("phase","committing")
    else s
  }
  pure def due(s:Session):str =
    if (s.phase=="pending") "patrol" else if (s.phase=="reading") "read" else if (s.phase=="checking") "commit" else "stop"
  pure def remaining(s:Session):int =
    if (s.phase=="pending") 4 else if (s.phase=="reading") 3 else if (s.phase=="checking") 2 else if (s.phase=="committing") 1 else 0
  pure def progress(s:Session):bool = {
    val t = advance(s,due(s))
    (eligible(s) and remaining(s)>0) implies (remaining(t)==remaining(s)-1 and (remaining(t)>0 or t.phase=="stopped"))
  }
  // 每次巡检为两端各分配一次机会。另一端读取悬而未决时，仍能处理本端已经返回的事件。
  pure def dispatch(a:Session,b:Session,ackA:bool,ackB:bool):(Session,Session) =
    (if (ackA or a.phase=="pending") advance(a,due(a)) else a,
     if (ackB or b.phase=="pending") advance(b,due(b)) else b)
  pure def legal(s:Session,e:str):bool = {
    val t = advance(s,e)
    all {
      (not(pinned(s)) and t.phase=="stopped") implies (e=="stop" and s.phase=="committing" and s.gate=="ready" and s.strikes<3),
      (pinned(s) and e!="verified" and e!="session" and not((e=="intact" or e=="unsubmitted") and s.phase=="uncertain")) implies (held(t) and pinned(t)),
      Set("reading","checking","committing").contains(t.phase) implies eligible(t),
      (e=="legacyUpgrade") implies (if (s.phase=="legacy") t==initial else t==s),
      (s.phase=="committing" and not(Set("session","verified","unsubmitted","reject").contains(e))) implies held(t),
      (e=="oldCallback" or (e=="lost" and s.phase!="committing") or e=="otherPeer") implies t==s,
      (e=="edge" and eligible(s) and s.phase=="pending") implies t.phase=="reading",
      progress(t),
      (s.phase=="committing" and (e=="reboot" or e=="lost")) implies t.phase=="uncertain",
      (s.phase=="committing" and e=="unsubmitted") implies (not(held(t)) and t.strikes==s.strikes+1),
      (s.phase=="pending" and e=="tick") implies (row(t)!="none" and (s.strikes==3 or s.gate=="ready" or row(t)==s.gate)),
      (s.phase=="pending" and s.strikes==3 and e!="mark" and e!="build") implies not(held(t)),
      (e=="build" or e=="mark") implies (held(s) or s.phase=="legacy" or t.strikes==0),
      (e=="reboot" and not(held(s))) implies (not(held(t)) and t.strikes==s.strikes),
      (e=="clean" and not(held(s)) and s.phase!="legacy") implies t.phase=="done",
    }
  }
  pure def extend(xs:Set[Session]):Set[Session] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(12).fold(Set(initial,legacy,legacyHeld),(xs,_)=>extend(xs))
  var state:Session
  var event:str
  action init = all { state'=initial, event'="init" }
  action take(e:str):bool = all { state'=advance(state,e), event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>events.forall(e=>legal(s,e))) and
    reachable.exists(s=>s.strikes==3) and gates.forall(g=>reachable.exists(s=>s.gate==g and s.late)))
  run independentTest = init.expect(reachable.forall(a=>{
    val forward = 1.to(4).fold((a,initial),(p,_)=>dispatch(p._1,p._2,false,true))
    val reverse = 1.to(4).fold((initial,a),(p,_)=>dispatch(p._1,p._2,true,false))
    forward._2.phase=="stopped" and reverse._1.phase=="stopped"
  }))
  action oldHeld = all { state'=legacyHeld, event'="oldHeld" }
  run heldUpgradeReplayTest = oldHeld.then(take("legacyUpgrade")).then(take("reboot")).then(take("legacyUpgrade"))
    .expect(state.strikes==2 and state.phase=="uncertain").then(take("unsubmitted"))
    .then(take("reboot")).then(take("legacyUpgrade")).then(take("patrol")).expect(state.strikes==3 and state.phase=="pending")
  action oldBudget = all { state'=legacy, event'="oldBudget" }
  run upgradeReplayTest = oldBudget.then(take("legacyUpgrade")).then(take("patrol")).then(take("read")).then(take("fail"))
    .then(take("reboot")).then(take("legacyUpgrade")).expect(state.strikes==1)
  run lostGateTest = init.then(take("patrol")).then(take("read")).then(take("commit")).then(take("legacyUpgrade"))
    .then(take("lost")).then(take("queue")).then(take("clean")).then(take("unsubmitted")).then(take("patrol"))
    .expect(state.gate=="queue" and state.strikes==1 and state.phase=="pending")
  run interruptedReplayTest = init.then(take("edge")).then(take("read")).then(take("commit")).then(take("reboot"))
    .then(take("oldCallback")).then(take("patrol")).then(take("intact")).then(take("patrol")).then(take("read")).then(take("clean"))
  run commitFailureReplayTest = init.then(take("patrol")).then(take("read")).then(take("commit")).then(take("unsubmitted"))
    .then(take("reboot")).then(take("build")).then(take("edge")).then(take("read")).then(take("commit")).then(take("stop"))
  run idleReplayTest = init.then(take("busy")).then(take("tick")).then(take("patrol")).then(take("ready")).then(take("edge"))
    .then(take("read")).then(take("commit")).then(take("stop")).then(take("verified"))
  run unknownReplayTest = init.then(take("unknown")).then(take("tick")).then(take("patrol")).then(take("ready"))
    .then(take("patrol")).then(take("read")).then(take("commit")).then(take("stop"))
  run queueReplayTest = init.then(take("queue")).then(take("tick")).then(take("patrol")).then(take("ready"))
    .then(take("edge")).then(take("read")).then(take("commit")).then(take("stop"))
  run revokedReplayTest = init.then(take("patrol")).then(take("read")).then(take("unknown")).then(take("commit")).then(take("stop"))
  run holdReplayTest = init.then(take("patrol")).then(take("read")).then(take("commit")).then(take("stop"))
    .then(take("lost")).then(take("reboot")).then(take("build")).then(take("mark")).then(take("clean")).then(take("verified"))
  run failureReplayTest = init.then(take("patrol")).then(take("read")).then(take("fail"))
    .then(take("patrol")).then(take("read")).then(take("fail")).then(take("patrol")).then(take("read")).then(take("fail"))
    .then(take("reboot")).then(take("patrol")).then(take("mark")).then(take("edge")).then(take("read")).then(take("commit")).then(take("stop"))
  run isolatedReplayTest = init.then(take("fault")).then(take("tick")).then(take("otherPeer")).then(take("ready")).then(take("patrol"))
    .then(take("read")).then(take("clean"))
  run handoffReplayTest = init.then(take("patrol")).then(take("handoff")).then(take("ready")).then(take("oldCallback")).then(take("stop"))
}
