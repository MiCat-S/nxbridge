// 一个父会话内，一次待核验的原生子轮次。完成事件按作者区间归属。
// 完成前须核实原文件接缝、身份、子轮次及可用路径。下界以后可能先有其他记录。
// final 代表唯一、原生排队、含有效序号的结果。sample 必须来自当前打开轮次的模型记录。
module childRead {
  type Proof = {phase:str,open:bool,sameTurn:bool,continued:bool}
  pure val initial = {phase:"waiting",open:true,sameTurn:false,continued:false}
  pure val events = Set("append","completed","wrongIdentity","beforeFloor","conflict","final","foreignFinal",
    "tool","older","sample","lateSample","end","abort","begin","compact","duplicate","gap","rollback","offered")
  pure def read(s:Proof):bool = s.phase=="read"
  pure def durable(s:Proof):bool = Set("read","pending","compacted").contains(s.phase)
  // 刷新与已读分别判断。原生队列、父子线程活动和其他投递仍由 refreshDelivery 独立阻挡。
  // 已记账的提醒可能仍在提交；队列、未决提交和 Hook 与单项通知状态独立。
  pure val notices = Set("due","offered","exhausted","settled")
  pure val holds = Set("none","hook","submitting","queued","unknown")
  pure def mayRefresh(s:Proof,notice:str,hold:str,fresh:bool):bool =
    durable(s) and fresh and notice!="due" and hold=="none"
  pure def advance(s:Proof,e:str):Proof = {
    val lost = { ...s,phase:"invalid",sameTurn:false,continued:false }
    val end = e=="end" or e=="abort"
    if (e=="rollback" or e=="gap") lost.with("open",false)
    else if (end or e=="begin") { ...s,open:not(end),sameTurn:false,continued:false }
    else if (e=="compact") { ...s,sameTurn:false,phase:if (s.phase=="pending") "compacted" else s.phase }
    else if (e=="completed" and s.phase=="waiting") s.with("phase","linked")
    else if (Set("wrongIdentity","conflict","beforeFloor").contains(e) and s.phase=="waiting") lost
    else if (e=="completed") lost
    else if (e=="foreignFinal" and s.phase=="linked") lost
    else if (e=="final" and s.phase=="linked") {
      if (s.open) { ...s,phase:"pending",sameTurn:true } else lost
    }
    else if (Set("final","duplicate","foreignFinal").contains(e) and durable(s)) lost
    else if (e=="sample" and s.open and s.phase=="pending") s.with("phase","read")
    else if (e=="tool" and s.sameTurn) s.with("continued",true)
    else s
  }
  pure def legal(s:Proof,e:str):bool = {
    val t=advance(s,e)
    all {
      (read(t) and not(read(s))) implies (s.phase=="pending" and s.open and e=="sample"),
      (t.continued and not(s.continued)) implies (s.open and s.sameTurn and e=="tool"),
      (not(t.open)) implies not(t.continued or t.sameTurn),
      Set("offered","append","lateSample","older").contains(e) implies t==s,
      (e=="compact") implies (read(t)==read(s) and t.phase!="pending"),
      (e=="compact") implies (durable(t)==durable(s)),
      (e=="duplicate" or e=="rollback" or e=="gap") implies (not(durable(t)) and not(t.continued)),
      (s.phase=="compacted") implies not(read(t)),
      (e=="rollback" or e=="gap" or s.phase=="invalid") implies not(read(t)),
      (e=="completed" and s.phase!="waiting") implies not(read(t)),
      (s.phase=="pending" and Set("end","abort","begin").contains(e)) implies t.phase=="pending",
      (s.phase=="pending" and s.open and e=="sample") implies read(t),
    }
  }
  pure def extend(xs:Set[Proof]):Set[Proof] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(6).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Proof
  var event:str
  action init = all { state'=initial,event'="init" }
  action take(e:str):bool = all { state'=advance(state,e),event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>events.forall(e=>legal(s,e))))
  run maintenanceTest = init.expect(reachable.forall(s=>notices.forall(n=>holds.forall(h=>
    not(mayRefresh(s,n,h,false)) and (mayRefresh(s,n,h,true)==
      (durable(s) and Set("offered","exhausted","settled").contains(n) and h=="none"))))))
  run compactDuplicateReplayTest = init.then(take("completed")).then(take("final")).then(take("tool"))
    .then(take("compact")).expect(mayRefresh(state,"offered","none",true) and not(read(state)))
    .then(take("duplicate")).expect(not(state.continued or mayRefresh(state,"offered","none",true)))
  run delayedReplayTest = init.then(take("append")).then(take("completed")).then(take("append")).then(take("final"))
    .then(take("tool")).then(take("older")).then(take("sample")).then(take("compact")).expect(read(state))
  run retryReplayTest = init.then(take("completed")).then(take("end")).then(take("begin")).then(take("final"))
    .then(take("offered")).then(take("end")).then(take("lateSample")).then(take("begin")).then(take("abort"))
    .then(take("begin")).then(take("tool")).then(take("older")).then(take("sample")).expect(read(state) and not(state.continued))
  run compactReplayTest = init.then(take("completed")).then(take("final")).then(take("abort")).then(take("compact"))
    .then(take("begin")).then(take("sample")).expect(not(read(state)))
  run duplicateReplayTest = init.then(take("completed")).then(take("final")).then(take("end")).then(take("begin"))
    .then(take("sample")).then(take("duplicate")).then(take("sample")).expect(not(read(state)))
  run foreignReplayTest = init.then(take("completed")).then(take("foreignFinal")).then(take("end")).then(take("begin"))
    .then(take("sample")).expect(not(read(state)))
  run rollbackReplayTest = init.then(take("completed")).then(take("final")).then(take("end")).then(take("rollback"))
    .then(take("begin")).then(take("sample")).expect(not(read(state)))
  run conflictReplayTest = init.then(take("append")).then(take("conflict")).then(take("final")).then(take("sample")).expect(not(read(state)))
  run repeatedReplayTest = init.then(take("completed")).then(take("final")).then(take("sample"))
    .then(take("completed")).then(take("final")).then(take("sample")).expect(not(read(state)))
  run staleFloorReplayTest = init.then(take("rollback")).then(take("begin")).then(take("completed"))
    .then(take("final")).then(take("sample")).expect(not(read(state)))
  run damagedReplayTest = init.then(take("append")).then(take("completed")).then(take("final")).then(take("gap"))
    .then(take("begin")).then(take("sample")).expect(not(read(state)))
}
