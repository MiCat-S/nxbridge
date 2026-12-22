module roomCodexSubscriptions {
  // 跟踪一条 App Server 线程。初始为用户房间根窗口或分叉，已有物理订阅，运行时零卸载延迟。
  // poll 是普通巡检，selector 是已核验退出但没有会话 ID，exit 是明确会话退出。
  // 三者只启动检查。idle、busy、waiting、unloaded 是随后返回的原生读取结果，unverified 表示读取没能确认。
  // read 和 unsubscribe 只记录本步的原生请求。fenced、closed 分别表示当前窗口等待退出核验、路由已关闭。
  type Frame = {read:bool,unsubscribe:bool,fenced:bool,closed:bool}
  type Fact = {seat:str,kind:str}
  type Window = {target:str,pair:bool,legacy:bool,attached:bool,route:str,fence:str,probe:str,opening:int,newer:str,
    control:str,approval:bool,gate:str,work:Set[Fact],copies:int,ageMs:int}
  pure val initial:Window = {target:"user",pair:false,legacy:false,attached:true,route:"current",fence:"none",
    probe:"none",opening:0,newer:"none",control:"free",approval:false,gate:"enabled",work:Set(),copies:0,ageMs:0}
  pure val checks = Set("poll","selector","exit")
  pure val results = Set("idle","busy","waiting","unloaded","unverified")
  pure val nativeEvents = Set("nativeReady","nativeWaiting","nativeBusy")
  pure val excluded = Set("daemon","embedded","managed","subagent")
  pure val controls = Set("stopped","takeover","controlBlocked","preparing","restarting","retiring")
  pure val gates = Set("paused","memberPaused","disabled","enabled")

  // accepted 是主动任务。copies 只计本次任期已经放出、可领取且未被先前唤醒覆盖的旁听副本。
  // 这里按默认门槛取边界，条数饱和到 7，时间取最老一件的实际等待。分批覆盖和退票另见 roomWake。
  // duty 是自己已读、尚欠答的原件。ask 和 answer 为仍有效问题的两端，wake 已通过可见性及唤醒准入。
  // inject 和 continuation 是当前线程、端点和资格下仍在核验的直接投递，不能由孤立的 unknown 推出。
  pure val inbound = Set("accepted","sending","runtimeQueued")
  pure val obligations = Set("duty","ask","answer")
  pure val signals = Set("wake","inject","continuation")
  pure val ignored = Set("deferred","held","unknown","progress","passiveNotice",
    "settledDuty","outbound","expiredQuestion","staleRoute")
  pure val facts = inbound.union(obligations).union(signals).union(ignored)
  pure val events = checks.union(results).union(nativeEvents).union(excluded).union(controls).union(gates).union(facts)
    .union(Set("opening","registered"))
    .union(Set("pair","promote","legacy","detached","other","rejoin","settle","approval","free","switch","open",
      "passive","lastMs","halfHour","covered","move","rebind","snapshot","reconnect","missing"))
  pure def addFact(s:Window,seat:str,kind:str):Window =
    { ...s,work:s.work.union(Set({seat:seat,kind:kind})) }
  pure def pending(s:Window):bool =
    if (s.pair) s.work.exists(f=>f.seat=="current" and
      (inbound.contains(f.kind) or signals.contains(f.kind) or f.kind=="ask" or f.kind=="answer"))
    else s.gate=="enabled" and
      (s.work.exists(f=>f.seat=="current" and (inbound.contains(f.kind) or obligations.contains(f.kind) or signals.contains(f.kind)))
       or (s.copies>0 and (s.copies>=7 or s.ageMs>=1800000)))
  // 旧配对无编号退出仍按原有未暂停的 accepted 判定。房间用同一份本成员工作阻止退出期间反向唤醒。
  pure def fenceNeeded(s:Window):bool = s.attached or
    (if (s.pair) s.gate!="paused" and s.work.contains({seat:"current",kind:"accepted"}) else pending(s))
  pure def permitted(s:Window):bool = s.opening==0 and s.target=="user" and s.control=="free" and s.route!="closed" and
    (s.route=="old" or s.fence!="none" or not(s.approval or pending(s)))

  // 新窗口正在登记时，旧窗口退出不能重新设门禁。其余退出先设门禁，再与在途检查合并。
  pure def begin(s:Window,e:str):Window = {
    val mark = s.opening==0 and (e=="exit" or (e=="selector" and not(s.legacy) and fenceNeeded(s)))
    val t = if (mark and s.target=="user" and s.route=="current") { ...s,fence:"closing" } else s
    if (t.probe=="none" and permitted(t)) { ...t,probe:if (t.fence=="none") "normal" else "closing" }
    else t
  }
  // thread/read 期间工作、审批、归属都可能改变。新会话不能承接原检查，下一次才可清理旧订阅。
  // waiting 表示原生仍在等审批或输入，只有从退出路径开始的检查可退订。真正 busy 一律保留。
  pure def finish(s:Window,e:str):Window = {
    val t = { ...s,probe:"none",newer:"none" }
    if (s.probe=="none" or s.probe=="stale" or not(permitted(s)) or e=="busy" or e=="unverified" or
        s.newer=="nativeBusy" or (s.newer=="nativeWaiting" and s.probe!="closing") or
        (s.newer!="none" and (e=="unloaded" or e=="missing")) or
        (e=="waiting" and (s.probe!="closing" or not(s.attached)))) t
    else if (s.route=="old") { ...t,attached:false }
    else if (e=="unloaded" or e=="missing" or (s.legacy and s.fence!="none")) { ...t,attached:false,route:"closed",fence:"none" }
    // 零延迟后台退订成功后还要再读一次，仍加载且空闲才证明有另一个客户端。
    else if (s.fence=="none" or (s.fence=="released" and not(s.attached) and e=="idle"))
      { ...t,attached:false,fence:"none" }
    else { ...t,attached:false,fence:"released" }
  }
  pure def advance(s:Window,e:str):Window =
    if (checks.contains(e)) begin(s,e)
    else if (results.contains(e) or e=="missing") finish(s,e)
    // 同一连接上晚于读取的加载、等待或忙碌事件，使旧的未加载结论失效。
    else if (nativeEvents.contains(e) and s.probe!="none") { ...s,newer:e }
    // 登记从首次异步等待前开始。重入时，先完成的一次不能替其余登记释放保护。
    else if (e=="opening") { ...s,opening:s.opening+1,fence:"none",probe:if (s.probe=="none") "none" else "stale" }
    else if (e=="registered" and s.opening>0) { ...s,opening:s.opening-1 }
    // 单条主动原文每次只保留一个状态。即使结果转为不明，独立注入预约仍须单独结清。
    else if (inbound.contains(e) or e=="unknown")
      addFact({ ...s,work:s.work.filter(f=>f.seat!="current" or not(inbound.contains(f.kind) or f.kind=="unknown")) },"current",e)
    else if (facts.contains(e)) addFact(s,"current",e)
    else if (e=="other") addFact(s,"other","accepted")
    else if (e=="passive" and s.copies<7) { ...s,copies:s.copies+1 }
    else if (e=="lastMs" and s.copies>0 and s.ageMs<1800000) { ...s,ageMs:1799999 }
    else if (e=="halfHour" and s.copies>0) { ...s,ageMs:1800000 }
    else if (e=="covered") { ...s,copies:0,ageMs:0 }
    else if (e=="rejoin") { ...s,work:s.work.map(f=>{ ...f,seat:"former" }),copies:0,ageMs:0 }
    else if (e=="settle") { ...s,work:Set(),copies:0,ageMs:0 }
    else if (gates.contains(e)) { ...s,gate:e }
    else if (excluded.contains(e)) { ...s,target:e }
    else if (controls.contains(e) or e=="free") { ...s,control:e }
    else if (e=="approval") { ...s,approval:true }
    else if (e=="pair" or e=="promote") { ...s,pair:e=="pair" }
    else if (e=="legacy") { ...s,legacy:true }
    else if (e=="detached") { ...s,attached:false }
    // move 同一会话换地址。snapshot 仅订阅快照旧，地址和会话仍匹配，沿用当前路由。
    // rebind 同址换代，reconnect 换物理连接。旧读取都不能替新连接退订或关闭它的路由。
    else if (e=="reconnect") { ...s,probe:if (s.probe=="none") "none" else "stale" }
    else if (Set("switch","move","open","rebind").contains(e)) { ...s,route:if (e=="switch" or e=="move") "old" else "current",
      probe:if (s.probe=="none") "none" else "stale",fence:"none" }
    else s
  pure def frame(s:Window,e:str,t:Window):Frame = {
    read:s.probe=="none" and t.probe!="none",
    unsubscribe:s.attached and not(t.attached) and (e=="idle" or e=="waiting"),
    fenced:t.fence!="none",closed:t.route=="closed"
  }
  var saved:Window
  var event:str
  var state:Frame
  action init = all {saved'=initial,event'="init",state'=frame(initial,"init",initial)}
  action take(e:str):bool = {
    val t = advance(saved,e)
    all {saved'=t,event'=e,state'=frame(saved,e,t)}
  }
  action step = { nondet e=events.oneOf() take(e) }

  // 每项证据分别检查在巡检前、读取中到达及无订阅的选择器退出。没有工作时须能真正退订。
  run scopeTest = init.expect(tuples(facts,Set("current","other","former"),gates).forall(((k,m,g))=>{
    val s = addFact({ ...initial,gate:g },m,k)
    val hold = g=="enabled" and m=="current" and not(ignored.contains(k))
    val first = begin(s,"poll")
    val last = finish({ ...s,probe:"normal" },"idle")
    val leaving = begin({ ...s,attached:false },"selector")
    and {
      (first.probe=="none")==hold, last.attached==hold, (leaving.fence=="closing")==hold,
      (finish({ ...s,probe:"normal" },"unloaded").route=="current")==hold,
      leaving.probe!="none", leaving.work==s.work, last.work==s.work,
      not(finish(begin(advance(s,"settle"),"poll"),"idle").attached),
    }
  }))
  run passiveTest = init.expect(tuples(Set(0,1,6,7),Set(0,1799999,1800000),gates).forall(((n,a,g))=>{
    val s = { ...initial,copies:n,ageMs:a,gate:g }
    val keep = g=="enabled" and (n==7 or n>0 and a==1800000)
    and {
      (begin(s,"poll").probe=="none")==keep,
      finish({ ...s,probe:"normal" },"idle").attached==keep,
      (begin({ ...s,attached:false },"selector").fence=="closing")==keep,
      not(pending(advance(s,"covered"))), not(pending(advance(s,"rejoin"))),
    }
  }))
  run authorityTest = init.expect(checks.forall(e=>{
    val pendingRead = begin(initial,e)
    and {
      excluded.union(controls).forall(k=>begin(advance(initial,k),e).probe=="none" and
        results.forall(r=>{
          val t = finish(advance(pendingRead,k),r)
          t.attached and t.route=="current"
        })),
      finish(pendingRead,"busy").attached,
      finish(pendingRead,"unverified")=={ ...pendingRead,probe:"none" },
      finish(pendingRead,"waiting").attached==(e=="poll"),
      finish(advance(pendingRead,"approval"),"idle").attached==(e=="poll"),
      results.forall(r=>{
        val t = finish(advance(pendingRead,"switch"),r)
        t.route=="old" and t.attached
      }),
    }
  }))
  run priorityTest = init.expect(facts.forall(k=>{
    val s = addFact({ ...initial,approval:true },"current",k)
    val ended = begin(s,"exit")
    val released = finish(ended,"idle")
    val old = finish(begin(advance(s,"switch"),"poll"),"idle")
    and {
      begin(s,"poll").probe=="none", ended.fence=="closing",
      released.fence=="released", not(released.attached), released.work==s.work,
      finish(begin(released,"poll"),"idle").fence=="none",
      finish(begin(released,"poll"),"unloaded").route=="closed",
      old.route=="old", not(old.attached), old.work==s.work,
      begin({ ...s,legacy:true },"selector").fence=="none",
      finish(begin({ ...s,legacy:true },"exit"),"idle").route=="closed",
    }
  }))
  // 无编号退出和在途巡检合并。退出门禁立即生效，原读取不获得在审批中退订的权限。
  run overlapTest = init.expect({
    val reading = addFact(begin(initial,"poll"),"current","accepted")
    val marked = begin(reading,"selector")
    val waiting = finish(marked,"waiting")
    and {
      not(frame(reading,"selector",marked).read), marked.fence=="closing", marked.work==reading.work,
      waiting.attached, waiting.fence=="closing", not(finish(begin(waiting,"poll"),"waiting").attached),
      finish(marked,"idle").fence=="released",
      finish(advance(marked,"open"),"unloaded").route=="current",
    }
  })
  // missing 是 thread/read 以明确的 -32600 回复未加载。与返回 notLoaded 共用异步门禁。
  run ownerTest = init.expect(checks.forall(e=>{
    val reading = begin(initial,e)
    val released = finish(begin(initial,"exit"),"idle")
    and {
      Set("move","rebind","open","reconnect").forall(k=>results.union(Set("missing")).forall(r=>{
        val t = finish(advance(reading,k),r)
        t.attached and t.route!="closed"
      })),
      finish(reading,"missing")==finish(reading,"unloaded"),
      finish(begin(released,"poll"),"waiting")==released,
      finish(begin(released,"poll"),"idle").fence=="none",
    }
  }))
  run reloadedTest = init.expect(tuples(checks,nativeEvents,Set("unloaded","missing")).forall(((e,n,r))=>{
    val t = finish(advance(begin(initial,e),n),r)
    val later = begin(t,"poll")
    and {
      t.attached, t.route=="current", finish(later,r).route=="closed",
      not(finish(advance(later,"nativeReady"),"idle").attached),
    }
  }))
  run openingTest = init.expect(checks.forall(e=>{
    val s = advance(advance(begin(initial,e),"opening"),"opening")
    val t = advance(finish(s,"missing"),"registered")
    and {
      t.fence=="none", t.attached, t.route=="current",
      checks.forall(k=>begin(s,k)==s and begin(t,k)==t),
      begin(advance(t,"registered"),"poll").probe=="normal",
    }
  }))
  run pairTest = init.expect(tuples(facts,gates).forall(((k,g))=>{
    val s = addFact({ ...initial,pair:true,gate:g },"current",k)
    val hold = Set("accepted","sending","runtimeQueued","ask","answer","wake","inject","continuation").contains(k)
    and {
      (begin(s,"poll").probe=="none")==hold,
      (begin({ ...s,attached:false },"selector").fence!="none")==(k=="accepted" and g!="paused"),
    }
  }))

  // settle 为结清当前工作。detached 保留打开的连接及用户路由，nxbridge 此时没有物理订阅。
  run reloadedReplayTest = init.then(take("poll")).then(take("nativeReady")).then(take("unloaded"))
    .expect(not(state.closed)).then(take("exit")).then(take("nativeWaiting")).then(take("missing"))
    .expect(state.fenced and not(state.closed)).then(take("poll")).then(take("idle")).expect(state.unsubscribe)
  run openingReplayTest = init.then(take("exit")).then(take("opening")).expect(not(state.fenced))
    .then(take("missing")).then(take("poll")).expect(not(state.read or state.closed))
    .then(take("opening")).then(take("exit")).expect(not(state.read or state.fenced))
    .then(take("registered")).then(take("selector")).expect(not(state.read or state.fenced))
    .then(take("registered")).then(take("poll")).expect(state.read).then(take("idle")).expect(state.unsubscribe)
  run promotionReplayTest = init.then(take("pair")).then(take("accepted")).then(take("poll")).expect(not(state.read))
    .then(take("promote")).then(take("poll")).expect(not(state.read))
    .then(take("settle")).then(take("poll")).expect(state.read).then(take("idle")).expect(state.unsubscribe)
  run deliveryReplayTest = init.then(take("accepted")).then(take("sending")).then(take("poll")).expect(not(state.read))
    .then(take("runtimeQueued")).then(take("poll")).expect(not(state.read))
    .then(take("settle")).then(take("poll")).expect(state.read).then(take("idle")).expect(state.unsubscribe)
  run countReplayTest = init.then(take("passive")).then(take("passive")).then(take("passive"))
    .then(take("passive")).then(take("passive")).then(take("passive")).then(take("poll")).expect(state.read)
    .then(take("passive")).then(take("idle")).expect(not(state.unsubscribe)).then(take("poll")).expect(not(state.read))
  run ageReplayTest = init.then(take("detached")).then(take("passive")).then(take("lastMs"))
    .then(take("selector")).expect(state.read and not(state.fenced)).then(take("unverified")).expect(not(state.closed))
    .then(take("halfHour")).then(take("selector")).expect(state.read and state.fenced)
    .then(take("unverified")).expect(state.fenced and not(state.closed))
    .then(take("poll")).then(take("unloaded")).expect(state.closed)
  run obligationsReplayTest = init.then(take("duty")).then(take("poll")).expect(not(state.read))
    .then(take("settle")).then(take("answer")).then(take("poll")).expect(not(state.read))
    .then(take("settle")).then(take("wake")).then(take("poll")).expect(not(state.read))
    .then(take("settle")).then(take("passiveNotice")).then(take("poll")).then(take("idle")).expect(state.unsubscribe)
  run filterReplayTest = init.then(take("continuation")).then(take("poll")).expect(not(state.read))
    .then(take("rejoin")).then(take("other")).then(take("passive")).then(take("unknown"))
    .then(take("poll")).expect(state.read).then(take("idle")).expect(state.unsubscribe)
  run lateReplayTest = init.then(take("poll")).expect(state.read).then(take("inject")).then(take("idle")).expect(not(state.unsubscribe))
    .then(take("settle")).then(take("poll")).then(take("accepted")).then(take("idle")).expect(not(state.unsubscribe))
    .then(take("paused")).then(take("poll")).expect(state.read).then(take("enabled")).then(take("idle")).expect(not(state.unsubscribe))
    .then(take("disabled")).then(take("poll")).then(take("idle")).expect(state.unsubscribe)
  run selectorReplayTest = init.then(take("detached")).then(take("accepted")).then(take("selector")).expect(state.read and state.fenced)
    .then(take("busy")).expect(state.fenced).then(take("poll")).then(take("unloaded")).expect(state.closed and not(state.fenced))
  run observerReplayTest = init.then(take("accepted")).then(take("selector")).expect(state.fenced)
    .then(take("idle")).expect(state.unsubscribe and state.fenced).then(take("poll")).then(take("idle")).expect(not(state.fenced or state.closed))
    .then(take("poll")).expect(not(state.read))
  run reopenReplayTest = init.then(take("exit")).then(take("open")).then(take("unloaded"))
    .expect(not(state.closed or state.fenced)).then(take("exit")).then(take("open")).then(take("idle"))
    .expect(not(state.unsubscribe or state.fenced)).then(take("poll")).then(take("idle")).expect(state.unsubscribe)
  run waitingReplayTest = init.then(take("selector")).then(take("idle")).expect(state.unsubscribe and state.fenced)
    .then(take("poll")).then(take("waiting")).expect(state.fenced)
    .then(take("poll")).then(take("idle")).expect(not(state.fenced or state.closed))
  run snapshotReplayTest = init.then(take("snapshot")).then(take("accepted")).then(take("poll")).expect(not(state.read))
    .then(take("selector")).expect(state.fenced).then(take("unloaded")).expect(state.closed and not(state.fenced))
  run moveReplayTest = init.then(take("poll")).then(take("move")).then(take("idle")).expect(not(state.unsubscribe))
    .then(take("accepted")).then(take("poll")).expect(state.read).then(take("idle")).expect(state.unsubscribe and not(state.closed))
  run connectionReplayTest = init.then(take("poll")).then(take("reconnect")).then(take("missing"))
    .expect(not(state.closed)).then(take("poll")).then(take("rebind")).then(take("idle")).expect(not(state.unsubscribe))
    .then(take("staleRoute")).then(take("poll")).then(take("idle")).expect(state.unsubscribe)
  run switchReplayTest = init.then(take("poll")).then(take("switch")).then(take("idle")).expect(not(state.unsubscribe))
    .then(take("accepted")).then(take("poll")).expect(state.read).then(take("idle")).expect(state.unsubscribe and not(state.closed))
}
