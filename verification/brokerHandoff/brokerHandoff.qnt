// tick 是控制面独立的时钟或有界步骤。假定最后一次崩溃后调度、本地独占锁和存储能正常推进。
// a、b 是两个独立的物理连接组。deliver 代表本组的一条新消息，原文的唯一认领另由 pairDelivery 验证。
// serving 时 tick 表示期间无新回执，现有连接和历史预算均已过期；每组也有独立的 timeout / ceiling。
// 一个成员可无限期没有进展。直连管道首次安全迁移见 holderLifetime，已发命令及回执见 holderStream。
module brokerHandoff {
  type Switch = { phase:str, lock:str, oldWriter:bool, newWriter:bool, a:str, b:str }
  pure val initial = {phase:"live",lock:"old",oldWriter:true,newWriter:false,a:"idle",b:"idle"}
  pure val forA = Map("aturn"->"turn","aapproval"->"approval","aobserver"->"observer","aoverflow"->"overflow",
    "alost"->"lost","afinish"->"finish","aconnected"->"connected","atimeout"->"timeout","alate"->"late",
    "aretry"->"retry","averified"->"verified","ahistory"->"history","aceiling"->"ceiling","adeliver"->"deliver")
  pure val forB = Map("bturn"->"turn","bapproval"->"approval","bobserver"->"observer","boverflow"->"overflow",
    "blost"->"lost","bfinish"->"finish","bconnected"->"connected","btimeout"->"timeout","blate"->"late",
    "bretry"->"retry","bverified"->"verified","bhistory"->"history","bceiling"->"ceiling","bdeliver"->"deliver")
  pure val events = Set("prepare","abort","tick","crash","contender").union(forA.keys()).union(forB.keys())
  pure val busy = Set("turn","approval","observer")
  pure val broken = Set("lost","overflow")
  pure val waiting = Set("attaching","retrying")
  pure def move(r:str, e:str, phase:str):str = {
    val serving = phase=="serving"
    if (phase=="draining") {
      if (r=="attaching" and e=="connected") "promotedLater"
      else if (broken.contains(e) or r=="attaching" and e=="timeout") "heldLater"
      else if (e=="ceiling" and r=="catchup") "degraded"
      else r
    }
    else if (phase=="resealed") r
    else if (broken.contains(e)) "held"
    else if (not(serving)) {
      if (busy.contains(e) and r!="held" and (phase=="live" or phase=="preparing")) e
      else if (e=="finish" and busy.contains(r)) "idle"
      else r
    }
    else if (e=="timeout" and waiting.contains(r)) "held"
    else if (e=="connected" and r=="attaching") "catchup"
    else if (e=="verified" and r=="retrying" or e=="history" and Set("catchup","degraded").contains(r)) "ready"
    else if (e=="ceiling" and r=="catchup") "degraded"
    else if (e=="retry" and r=="held") "retrying"
    else if (e=="deliver" and Set("ready","degraded").contains(r)) "delivered"
    else r
  }
  pure def attach(r:str):str = if (r=="held") "held" else "attaching"
  pure def elapsed(r:str):str = if (waiting.contains(r)) "held" else if (r=="catchup") "degraded" else r
  pure def resume(r:str):str = if (r=="promotedLater") "catchup" else if (r=="heldLater") "held" else r
  pure def release(s:Switch):Switch =
    s.with("phase","released").with("lock","free").with("newWriter",false).with("oldWriter",false)
  pure def advance(s:Switch,e:str):Switch = {
    val serving = s.phase=="serving"
    if (e=="prepare" and s.phase=="live") s.with("phase","preparing")
    else if (e=="abort" and s.phase=="preparing") s.with("phase","live")
    // crash 表示确认持锁进程已退出。失联、未知或第二位候选者均不能解除独占。
    else if (e=="crash") release(s).with("a","held").with("b","held")
    // 继任者已经对外服务时还可再次交接。排空中到达的组结果，回滚后才启动补证。
    else if (e=="prepare" and serving) s.with("phase","draining")
    else if (e=="abort" and s.phase=="draining") s.with("phase","serving").with("a",resume(s.a)).with("b",resume(s.b))
    else if (e=="tick" and s.phase=="draining") s.with("phase","resealed").with("newWriter",false).with("a","closed").with("b","closed")
    else if (e=="tick" and s.phase=="preparing") s.with("phase","committed")
    else if (e=="tick" and s.phase=="committed") s.with("phase","sealed").with("oldWriter",false)
    else if (e=="tick" and s.phase=="sealed") release(s)
    else if (e=="tick" and s.phase=="released") s.with("phase","acquired").with("lock","new").with("newWriter",true)
    else if (e=="tick" and s.phase=="acquired") s.with("phase","serving").with("a",attach(s.a)).with("b",attach(s.b))
    // 控制已就绪。此时 tick 代表下一次连接预算到期，不依赖收到任何成员事件。
    else if (e=="tick" and serving) s.with("a",elapsed(s.a)).with("b",elapsed(s.b))
    else if (forA.keys().contains(e)) s.with("a",move(s.a,forA.get(e),s.phase))
    else if (forB.keys().contains(e)) s.with("b",move(s.b,forB.get(e),s.phase))
    else s
  }
  pure val remaining = Map("live"->0,"preparing"->5,"committed"->4,"sealed"->3,"released"->2,"acquired"->1,"serving"->0,"draining"->1,"resealed"->0)
  pure def responsive(r:str,e:str,after:str):bool = all {
    (broken.contains(e)) implies after=="held",
    (waiting.contains(r) and e=="timeout") implies after=="held",
    (r=="attaching" and e=="connected") implies after=="catchup",
    (r=="catchup" and e=="history" or r=="retrying" and e=="verified") implies after=="ready",
    (r=="catchup" and e=="ceiling") implies after=="degraded",
    (r=="catchup" and e=="deliver") implies after==r,
    (Set("ready","degraded").contains(r) and e=="deliver") implies after=="delivered",
    (e=="late" or (e=="connected" and r!="attaching")) implies after==r,
    (r=="held" and e!="retry") implies after=="held",
  }
  pure def legal(s:Switch,e:str):bool = {
    val t = advance(s,e)
    val n = remaining.get(s.phase)
    all {
      not(t.oldWriter and t.newWriter),
      t.oldWriter == Set("live","preparing","committed").contains(t.phase),
      t.newWriter == Set("acquired","serving","draining").contains(t.phase),
      (t.lock=="old") == (t.oldWriter or t.phase=="sealed"),
      (t.lock=="new") == (t.newWriter or t.phase=="resealed"),
      (not(s.oldWriter)) implies not(t.oldWriter),
      (not(s.newWriter) and t.newWriter) implies (s.lock=="free" and e=="tick"),
      (e=="abort" and s.phase!="preparing" and s.phase!="draining" or e=="contender") implies t==s,
      (e=="tick" and n>0) implies (remaining.get(t.phase)==n-1 and (n==1 implies Set("serving","resealed").contains(t.phase))),
      (e=="tick" and s.phase=="serving") implies (not(waiting.contains(t.a)) and not(waiting.contains(t.b)) and t.a!="catchup" and t.b!="catchup"),
      e=="crash" implies (t.a=="held" and t.b=="held" and t.lock=="free"),
      (s.phase=="serving" and e=="prepare") implies t.phase=="draining",
      (s.phase=="draining" and s.a=="attaching" and e=="aconnected") implies t.a=="promotedLater",
      (s.phase=="draining" and (e=="alost" or e=="aoverflow" or s.a=="attaching" and e=="atimeout")) implies t.a=="heldLater",
      (s.phase=="draining" and s.a=="catchup" and e=="aceiling") implies t.a=="degraded",
      (s.phase=="resealed" and e!="crash") implies t==s,
      (s.phase=="draining" and e=="abort") implies (t.phase=="serving" and t.a==resume(s.a) and t.b==resume(s.b)),
      (s.phase=="draining" and e=="tick") implies (t.a=="closed" and t.b=="closed" and not(t.newWriter)),
      (t.phase!="draining") implies Set(t.a,t.b).intersect(Set("promotedLater","heldLater")).size()==0,
      (forA.keys().contains(e) or forB.keys().contains(e)) implies (t.phase==s.phase and t.lock==s.lock),
      forA.keys().contains(e) implies (t.b==s.b and (s.phase=="serving" implies responsive(s.a,forA.get(e),t.a))),
      forB.keys().contains(e) implies (t.a==s.a and (s.phase=="serving" implies responsive(s.b,forB.get(e),t.b))),
    }
  }
  pure def extend(xs:Set[Switch]):Set[Switch] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(16).fold({seen:Set(initial),front:Set(initial)},(xs,_)=>{
    val fresh = extend(xs.front).exclude(xs.seen)
    {seen:xs.seen.union(fresh),front:fresh}
  }).seen
  var state:Switch
  var event:str
  action init = all { state'=initial, event'="init" }
  action take(e:str):bool = all { state'=advance(state,e), event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  action switch = take("prepare").then(take("tick")).then(take("tick")).then(take("tick")).then(take("tick")).then(take("tick"))
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>events.forall(e=>legal(s,e))) and
    busy.forall(r=>reachable.exists(s=>s.phase=="preparing" and s.a=="turn" and s.b==r)) and
    waiting.union(Set("held","catchup","degraded")).forall(r=>reachable.exists(s=>s.a=="delivered" and s.b==r)))

  // 固定一次交接的预期代次。旧版没有生命周期锁记录，封存后仍可能同时留下进程和运行时登记。
  // 登记已扣除自己和已释放的锁持有者。legacy 表示旧登记缺省格式，native 表示本机格式。
  type Registration = { pid:int, start:str, format:str, probe:str }
  type Inspection = { reserved:bool, updater:bool, origin:bool, target:bool, status:str,
    readable:bool, records:Set[Registration] }
  pure val predecessor = {pid:1,start:"old",format:"native",probe:"alive"}
  pure val evidence = {reserved:true,updater:true,origin:true,target:true,status:"sealed",
    readable:true,records:Set(predecessor)}
  pure def admitted(custody:bool,i:Inspection):bool = {
    // reserved 核对令牌和期限，updater 核对预约持有者代次。确认死亡只允许走普通登记检查。
    val verified = i.reserved and i.updater and i.origin and i.target
    val sealed = custody and i.status=="sealed"
    and {
      custody implies (verified and Set("sealed","dead").contains(i.status)),
      i.readable,
      i.records.forall(r=>r.probe=="dead" or (sealed and r.pid==predecessor.pid and
        r.start==predecessor.start and Set("native","legacy").contains(r.format))),
    }
  }
  pure val legacyRecord = predecessor.with("format","legacy")
  pure val confirmed = Set(evidence,evidence.with("records",Set(legacyRecord)),
    evidence.with("records",Set(legacyRecord,predecessor)),
    evidence.with("records",Set(predecessor,predecessor.with("pid",2).with("probe","dead"))))
  pure val exited = evidence.with("status","dead").with("records",Set(predecessor.with("probe","dead")))
  pure val unrelated = Set(predecessor.with("pid",2),predecessor.with("start","reused"),predecessor.with("format","foreign"))
    .map(r=>Set("alive","unknown").map(p=>r.with("probe",p))).flatten()
  pure val blocked = Set(evidence.with("reserved",false),evidence.with("updater",false),evidence.with("origin",false),
    evidence.with("target",false),evidence.with("status","preparing"),evidence.with("status","unknown"),
    evidence.with("status","dead"),evidence.with("readable",false),exited.with("reserved",false),exited.with("status","unknown"))
    .union(unrelated.map(r=>evidence.with("records",Set(r))))
    .union(unrelated.map(r=>evidence.with("records",Set(predecessor,r))))
  run legacyAdmissionTest = init.expect(and {
    confirmed.forall(i=>admitted(true,i) and not(admitted(false,i))),
    blocked.forall(i=>not(admitted(true,i))),
    admitted(false,exited.with("reserved",false)) and admitted(true,exited),
    not(admitted(false,evidence.with("records",Set(predecessor.with("probe","unknown"))))),
  })

  // 私有端点肯定答复 sealed 和库封存是不同的观察。只有 released 已经交还锁。
  // 启动者预检和接班服务复核各取当时的证据，前一次许可不能跨越预约失效或新增登记。
  pure def legacyTake(s:Switch,launch:Inspection,service:Inspection):Switch =
    if (s.phase=="released" and admitted(true,launch) and admitted(true,service)) advance(s,"tick") else s
  run legacyRecheckTest = init.expect({
    val committed = advance(advance(initial,"prepare"),"tick")
    val locked = advance(committed,"tick")
    val ready = advance(locked,"tick")
    val acquired = advance(ready,"tick")
    and {
      Set(initial,committed,locked,acquired).forall(s=>legacyTake(s,evidence,evidence)==s),
      ready.lock=="free" and not(ready.oldWriter) and acquired.newWriter and not(acquired.oldWriter),
      confirmed.union(Set(exited)).forall(i=>legacyTake(ready,evidence,i)==acquired),
      blocked.forall(i=>legacyTake(ready,evidence,i)==ready and legacyTake(ready,i,evidence)==ready),
    }
  })

  run approvalReplayTest = init.then(take("aturn")).then(take("bapproval")).then(switch).then(take("aconnected"))
    .then(take("adeliver")).then(take("ahistory")).then(take("adeliver")).then(take("tick")).then(take("blate")).then(take("bconnected"))
  run overflowReplayTest = init.then(take("aobserver")).then(take("boverflow")).then(switch).then(take("aconnected"))
    .then(take("aceiling")).then(take("adeliver")).then(take("bconnected")).then(take("bretry")).then(take("bconnected")).then(take("bverified"))
  run crossedReplayTest = init.then(switch).then(take("bconnected")).then(take("alost")).then(take("aconnected"))
    .then(take("bhistory")).then(take("bdeliver")).then(take("aretry")).then(take("alate")).then(take("atimeout")).then(take("averified"))
  run afterServeReplayTest = init.then(switch).then(take("aconnected")).then(take("boverflow")).then(take("bconnected"))
    .then(take("ahistory")).then(take("adeliver")).then(take("alost")).then(take("aconnected")).then(take("crash")).then(take("tick")).then(take("tick"))
  run crashReplayTest = init.then(take("blost")).then(take("prepare")).then(take("abort")).then(take("prepare"))
    .then(take("tick")).then(take("abort")).then(take("tick")).then(take("contender")).then(take("tick"))
    .then(take("tick")).then(take("crash")).then(take("tick")).then(take("tick")).then(take("aconnected"))
    .then(take("aretry")).then(take("averified")).then(take("adeliver"))
  run rollbackReplayTest = init.then(switch).then(take("prepare")).then(take("aconnected")).then(take("btimeout"))
    .then(take("abort")).then(take("ahistory")).then(take("adeliver"))
  run sealAgainReplayTest = init.then(switch).then(take("aconnected")).then(take("prepare"))
    .then(take("bconnected")).then(take("tick")).then(take("bhistory"))
  run revokeReplayTest = init.then(switch).then(take("prepare")).then(take("aconnected")).then(take("alost"))
    .then(take("abort")).then(take("aceiling")).then(take("adeliver"))
  run deferredClockReplayTest = init.then(switch).then(take("aconnected")).then(take("prepare"))
    .then(take("aceiling")).then(take("abort")).then(take("adeliver"))
  run ceilingReplayTest = init.then(switch).then(take("aconnected")).then(take("tick")).then(take("adeliver"))
}
