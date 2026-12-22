// 一次接管尝试。阶段 checking 表示还没有持久化的进程内互斥，reserved 起阻止其他窗口。
// takeoverExit 提供与租约、控制器、入口、容器及协调器代次同时匹配的证据。
// takeoverCustody 处理旧端点和现任资格。这里不根据当前成员是否在场来决定能否巡检。
module takeoverLease {
  type Lease = {mode:str,phase:str,origin:str,opaque:bool,boot:bool,authorized:bool,asserted:bool,record:str,backendDead:bool,backendClosed:bool,
    foregroundClosed:bool,settled:bool,recovered:bool}
  pure val initial = {mode:"",phase:"free",origin:"current",opaque:false,boot:false,authorized:true,asserted:false,record:"original",backendDead:false,backendClosed:false,
    foregroundClosed:false,settled:false,recovered:false}
  pure val modes = Set("remote","child","agy")
  pure val preparing = Set("reserved","armed","stopping","accepted","cancelled","stopped")
  pure val interrupted = Set("lostReply","restart","stopFailed","reboot")
  pure val waiting = Set("uncertain","handoff","partial")
  pure val stopping = Set("stopping","accepted")
  pure val pending = stopping.union(waiting)
  pure val unclaimed = Set("ready","earlyNative")
  pure val groupEligible = Set("registered","passive","remoteObserved")
  pure val launched = groupEligible.union(Set("claimed"))
  pure val registered = Set("registered","earlyNative","passive")
  pure val published = unclaimed.union(launched)
  // 签发来源、容器证据和启动基线互相独立。旧版无门入口没有完整的容器证明。
  // 早期 AGY 若保留了 Job 和精确持有者仍可证实退出。登记后丢失入口或容器则归入 opaque。
  pure val imports = Map(
    "importLegacy"->("remote","legacy",true),"importLegacyChild"->("child","legacy",true),
    "importLegacyAgy"->("agy","legacy",true),"importOldJob"->("agy","oldGated",false),
    "importOldOpaque"->("agy","oldGated",true))
  pure val publications = Set("publish","publishUnmeasured")
  // 明确区分新旧回调，错误控制器、旧租约和被替换的协调器都不得提交。
  pure val current = {epoch:1,lease:1,controller:1,handoff:1,worker:1}
  pure val callbacks = Map(
    "claim"->("claim",current),"wrongController"->("claim",current.with("controller",0)),
    "staleClaim"->("claim",current.with("lease",0)),
    "publish"->("publish",current),"latePublish"->("publish",current.with("epoch",0)),
    "stopConfirmed"->("stopConfirmed",current),"staleStop"->("stopConfirmed",current.with("epoch",0)),
    "cancelStop"->("cancelStop",current),"wrongHandoff"->("cancelStop",current.with("handoff",0)),
    "workerRejected"->("workerRejected",current),"wrongWorker"->("workerRejected",current.with("worker",0)),
    "workerFinal"->("workerFinal",current),"wrongFinal"->("workerFinal",current.with("handoff",0)),
    "otherWorkerFinal"->("workerFinal",current.with("worker",0)),
    "asserted"->("asserted",current),"staleAssertion"->("asserted",current.with("lease",0)),
    "noSpawn"->("noSpawn",current),"wrongNoSpawn"->("noSpawn",current.with("controller",0)),
    "remoteProof"->("remoteProof",current),"staleProof"->("remoteProof",current.with("epoch",0)),
    "groupExited"->("groupExited",current),"staleGroup"->("groupExited",current.with("lease",0)),
    "exited"->("exited",current),"staleVerdict"->("exited",current.with("lease",0)))
  pure val events = modes.union(imports.keys()).union(callbacks.keys()).union(interrupted).union(publications)
    .union(Set("reserve","arm","submit","workerAccepted","workerPartial","workerSave","importOldWorker","verifiedUnsubmitted","revoke","patrol","backendDead","register","secondOpen","opaque",
      "ended","active","unknown","not_started","notStartedReport","recover","rejected","lateHandoff","successor","writeStopped","noHandoffFile"))
  pure def held(s:Lease):bool = not(Set("free","checking","done").contains(s.phase))
  // record 表示原代次记录。worker 与协调器写交接文件时都须在同一临界区核对代次并提交。
  // 后继出现后只能读原 worker 的独立回执，绝不再改写共用文件。
  pure def displaced(s:Lease):bool = s.record=="successor"
  pure def handoff(s:Lease):Lease =
    if (s.mode=="child" and not(displaced(s))) s.with("record","handoff") else s
  // 已发布租约的退出提交包括 takeoverCustody 的交接文件和历史事务。远程窗口没有原生登记步骤。
  pure def finish(s:Lease):Lease =
    { ...s,phase:"done",asserted:false,settled:true,foregroundClosed:registered.contains(s.phase),backendClosed:s.backendDead }
  // 已证实没有交出启动权。原代次已停止时还须结清交接文件。若文件已被后继替换，不能重写它。
  pure def stopped(s:Lease):Lease =
    { ...s,backendDead:true,phase:if (s.mode=="child" and not(displaced(s))) "writePending" else "abandoned" }
  pure def advance(s:Lease,input:str):Lease = {
    val request=if (callbacks.keys().contains(input)) callbacks.get(input) else (input,current)
    val e=request._1
    val proof=request._2
    val phase=s.phase
    val exclusive=s.mode!="remote"
    val worker=s.mode=="child" and s.origin=="current"
    if (proof!=current) s
    else if (e=="revoke") s.with("authorized",false)
    // 后继永久撤销发布和写文件的资格。即使请求中断，旧 worker 在途的副作用也须单独结清。
    else if (e=="successor") {
      val lost={ ...s,authorized:false,record:"successor" }
      if (Set("reserved","cancelled","stopped","writePending","written").contains(phase))
        lost.with("phase","abandoned")
      else lost
    }
    else if (phase=="done") {
      if (e=="recover" and s.authorized and s.backendClosed) s.with("recovered",true) else s
    }
    else if (modes.contains(e) or e=="secondOpen") {
      if (phase=="free" and s.authorized and e!="secondOpen") { ...s,mode:e,phase:"checking" } else s
    }
    else if (phase=="free" and imports.keys().contains(e)) {
      val row=imports.get(e)
      { ...s,mode:row._1,phase:"ready",origin:row._2,opaque:row._3,backendDead:row._1!="remote" }
    }
    // 升级前停止的结果未知，旧 worker 没有按交接编号撤销的协议。等待期间由 takeoverPatrol 计时。
    else if (phase=="free" and e=="importOldWorker") { ...s,mode:"child",origin:"oldWorker",phase:"uncertain" }
    else if (phase=="checking" and (interrupted.contains(e) or (not(s.authorized) and e=="reserve")))
      s.with("phase","done")
    else if (phase=="checking" and e=="reserve") s.with("phase","reserved")
    else if (not(held(s))) s
    // armed 已落盘，下一步才发送。中断后巡检不能区分尚未发出和回执丢失。
    else if (phase=="reserved" and e=="arm" and s.mode=="child" and s.authorized) s.with("phase","armed")
    else if (e=="submit" and s.authorized and ((worker and phase=="armed") or (s.mode=="agy" and phase=="reserved")))
      s.with("phase","stopping")
    else if (phase=="armed" and (interrupted.contains(e) or (not(s.authorized) and e=="patrol")))
      s.with("phase",if (s.backendDead) "abandoned" else "uncertain")
    else if (phase=="reserved" and (interrupted.contains(e) or (not(s.authorized) and e=="patrol")))
      s.with("phase","abandoned")
    // 当前 worker 对同一 handoffId 串行受理、拒绝或撤销。先持久化拒绝，再确认。
    // 撤销也写入拒绝记录，迟到的停止不再执行。确认丢失后巡检读取同一份记录。
    else if (worker and
      ((e=="cancelStop" and phase=="uncertain") or (e=="workerRejected" and Set("stopping","uncertain").contains(phase))))
      s.with("phase","cancelled")
    else if (phase=="cancelled" and (e=="rejected" or e=="patrol")) s.with("phase","abandoned")
    // 受理仅表示禁止撤销。中断超时、已停掉部分子进程或单个 worker 退出都不证明整代退出。
    // workerFinal 是原 worker 落盘的失败终态：相关操作均已结束、不会继续停止，并已核对原托管状态。
    // 不修改后继文件，不授予新启动权。若没有这个结论，继续等待整代确证。
    else if (worker and not(s.backendDead) and e=="workerSave" and Set("accepted","handoff").contains(phase)) handoff(s)
    else if (worker and pending.contains(phase) and (e=="workerFinal" or e=="workerPartial")) {
      if (s.backendDead) stopped(s)
      else if (e=="workerPartial") s.with("phase","partial")
      else { ...s,phase:"cancelled",record:if (displaced(s)) s.record else "original" }
    }
    else if (worker and e=="workerAccepted" and Set("stopping","uncertain").contains(phase))
      s.with("phase",if (phase=="stopping") "accepted" else "handoff")
    else if (phase=="accepted" and interrupted.contains(e))
      (if (s.backendDead) stopped(s) else s.with("phase","handoff"))
    else if (phase=="uncertain" and s.origin=="oldWorker" and e=="verifiedUnsubmitted") s.with("phase","abandoned")
    // 提交后的错误可能只是回执丢失，只有明确拒绝才说明请求未被受理。
    // 单独看到后台退出也要等正在执行的停止请求结束。中断后不重发，迟到确证只用于结算。
    else if (phase=="stopping" and interrupted.contains(e))
      (if (s.backendDead) stopped(s) else s.with("phase","uncertain"))
    else if (stopping.contains(phase) and e=="stopConfirmed")
      (if (displaced(s)) stopped(s) else handoff({ ...s,phase:"stopped",backendDead:true }))
    else if (s.mode=="agy" and Set("stopping","uncertain").contains(phase) and e=="rejected")
      (if (s.backendDead) stopped(s) else s.with("phase","abandoned"))
    else if (phase=="uncertain" and e=="lateHandoff" and s.mode=="child") handoff(s.with("phase","handoff"))
    else if (waiting.contains(phase) and Set("backendDead","stopConfirmed").contains(e))
      stopped(if (e=="stopConfirmed") handoff(s) else s)
    else if (phase=="stopped" and (interrupted.contains(e) or (not(s.authorized) and e=="patrol"))) stopped(s)
    else if (e=="backendDead")
      { ...s,backendDead:true,phase:if (Set("reserved","armed").contains(phase)) "abandoned" else phase }
    // 整代死亡后若核实本次从未写入交接文件，无需补造 handoff 或 stopped。
    else if (phase=="writePending" and e=="noHandoffFile" and s.record=="original") s.with("phase","abandoned")
    else if (phase=="writePending" and e=="writeStopped") { ...s,phase:"written",record:"stopped" }
    else if (Set("abandoned","written").contains(phase) and e=="patrol") finish(s)
    else if (publications.contains(e) and (phase=="stopped" or (phase=="reserved" and not(exclusive)))) {
      if (s.authorized) { ...s,phase:"ready",boot:e=="publish" }
      else if (exclusive) stopped(s) else s.with("phase","abandoned")
    }
    else if (not(published.contains(phase))) s
    // asserted 只记下原租约上的用户声明。保留原阶段、证据和成员资格，继续巡检。
    // 本模型只处理精确退出证明。声明后另行核验静默期和副作用的路径单独建模。
    else if (e=="asserted" and not(displaced(s))) s.with("asserted",true)
    else if (e=="opaque") s.with("opaque",true)
    // 旧版可能在 claim 前登记。撤权后的有效代次只做历史记录，不为当前成员激活端点。
    else if (e=="register" and exclusive and s.origin=="legacy" and phase=="ready") s.with("phase","earlyNative")
    else if (e=="claim" and unclaimed.contains(phase) and not(s.asserted)) {
      if (phase=="earlyNative") s.with("phase",if (s.authorized) "registered" else "passive")
      else if (s.authorized or s.origin=="legacy") s.with("phase","claimed")
      else s
    }
    // 仍须保留核验过的原生代次，但声明本身不能让迟到回调激活端点。
    else if (e=="register" and exclusive and phase=="claimed")
      s.with("phase",if (s.authorized and not(s.asserted)) "registered" else "passive")
    // noSpawn 为启动前精确回执。not_started 为有门且未放行时控制器已退。普通报告没有这两种证明。
    // reboot 只覆盖已持久化且核对过的原启动域。远程后台死亡需要独立的原生代次证据。
    else if (phase=="ready" and (e=="noSpawn" or (e=="not_started" and s.origin!="legacy"))) finish(s)
    // 远程观察仅保存本租约的退出证据，不创建前台端点，也不接管常驻后台。
    else if (e=="remoteProof" and not(exclusive) and phase=="claimed" and s.opaque and s.origin=="current")
      s.with("phase","remoteObserved")
    // takeoverExit 另行核验唯一同组原生、入口及原生均退出和未失锚的空组。
    else if (e=="groupExited" and s.opaque and s.origin=="current" and groupEligible.contains(phase)) finish(s)
    else if ((e=="reboot" and s.boot) or (e=="exited" and launched.contains(phase) and not(s.opaque))) finish(s)
    else s
  }
  pure def legal(s:Lease,e:str):bool = {
    val t=advance(s,e)
    all {
      (published.contains(t.phase) and t.mode!="remote") implies t.backendDead,
      (t.mode=="remote") implies not(registered.contains(t.phase) or t.foregroundClosed),
      (t.phase=="remoteObserved") implies (t.mode=="remote" and t.opaque and t.origin=="current" and
        (s.phase=="remoteObserved" or (e=="remoteProof" and s.phase=="claimed"))),
      (s.phase!="free") implies (s.mode==t.mode and s.origin==t.origin),
      (s.origin!="current") implies not(t.boot),
      (s.origin=="legacy") implies t.opaque,
      s.opaque implies t.opaque,
      published.contains(s.phase) implies t.boot==s.boot,
      (held(s) and (modes.contains(e) or e=="recover")) implies t==s,
      Set("wrongController","staleClaim","latePublish","staleStop","staleVerdict","wrongNoSpawn","wrongWorker","wrongHandoff","wrongFinal","otherWorkerFinal","staleAssertion",
        "secondOpen","active","unknown","ended","notStartedReport","staleGroup","staleProof").contains(e) implies t==s,
      (preparing.contains(s.phase)) implies (held(t) and not(t.settled)),
      (e=="successor" or not(s.authorized)) implies not(t.authorized),
      (displaced(s) or e=="successor") implies displaced(t),
      displaced(t) implies (not(t.authorized) and not(Set("writePending","written","stopped").contains(t.phase))),
      (displaced(s) and Set("workerSave","writeStopped").contains(e)) implies t==s,
      (t.record=="handoff" and t.record!=s.record) implies
        (s.mode=="child" and not(displaced(s)) and Set("workerSave","stopConfirmed","lateHandoff").contains(e)),
      (s.record=="handoff" and e=="noHandoffFile") implies t==s,
      (s.record!="stopped" and t.record=="stopped") implies
        (e=="writeStopped" and s.phase=="writePending" and s.backendDead and not(displaced(s))),
      (pending.contains(s.phase) and e=="successor") implies (t.phase==s.phase and held(t)),
      (Set("reserved","armed").contains(s.phase) and e=="backendDead") implies t.phase=="abandoned",
      (s.phase!="stopping" and t.phase=="stopping" and s.mode=="child") implies
        (s.phase=="armed" and e=="submit" and s.authorized),
      // 原调用仍持有交接权。巡检可以报告停止进度，不能改变租约或提前归还。
      (stopping.contains(s.phase) and e=="patrol") implies t==s,
      (stopping.contains(s.phase) and e=="backendDead") implies (t.phase==s.phase and t.backendDead),
      (s.phase=="stopping" and interrupted.contains(e) and not(s.backendDead)) implies t.phase=="uncertain",
      (s.phase=="accepted" and interrupted.contains(e) and not(s.backendDead)) implies t.phase=="handoff",
      (s.phase=="armed" and interrupted.contains(e) and not(s.backendDead)) implies t.phase=="uncertain",
      (s.phase!="cancelled" and t.phase=="cancelled") implies (s.mode=="child" and s.origin=="current" and
        ((s.phase=="uncertain" and e=="cancelStop") or (Set("uncertain","stopping").contains(s.phase) and e=="workerRejected") or
          (e=="workerFinal" and pending.contains(s.phase)))),
      (s.phase=="cancelled" and not(Set("rejected","patrol","successor").contains(e))) implies t.phase=="cancelled",
      (Set("handoff","accepted","partial").contains(s.phase) or s.origin=="oldWorker") implies
        (not(Set("workerRejected","cancelStop").contains(e)) or t==s),
      (s.origin=="oldWorker" and Set("workerFinal","workerAccepted","workerPartial").contains(e)) implies t==s,
      (pending.contains(s.phase) and not(pending.contains(t.phase))) implies
        (t.backendDead or t.phase=="cancelled" or (s.origin=="oldWorker" and e=="verifiedUnsubmitted") or
          (s.mode=="agy" and e=="rejected")),
      (s.phase=="uncertain" and s.mode=="child" and e=="rejected") implies t==s,
      (waiting.contains(s.phase) and not(Set("backendDead","stopConfirmed","successor","rejected","lateHandoff",
        "workerRejected","cancelStop","verifiedUnsubmitted","workerFinal","workerPartial","workerAccepted").contains(e))) implies t.phase==s.phase,
      (waiting.contains(s.phase) and Set("backendDead","stopConfirmed").contains(e)) implies
        (t.backendDead and t.phase==(if (s.mode=="child" and not(displaced(s))) "writePending" else "abandoned")),
      (s.phase=="writePending" and e=="writeStopped") implies t.phase=="written",
      (s.phase=="written" and e=="restart") implies t==s,
      (Set("abandoned","written").contains(s.phase) and e=="patrol") implies t.settled,
      (not(s.authorized) and e=="claim" and s.phase=="ready" and s.origin!="legacy") implies t==s,
      (t.phase=="ready" and s.phase!="ready" and t.origin=="current") implies (publications.contains(e) and s.authorized and
        (if (s.mode=="remote") s.phase=="reserved" else s.phase=="stopped")),
      (t.phase=="earlyNative") implies (t.origin=="legacy" and t.mode!="remote"),
      (t.phase=="registered" and s.phase!="registered") implies (s.authorized and not(s.asserted) and
        ((e=="register" and s.phase=="claimed") or (e=="claim" and s.phase=="earlyNative"))),
      (e=="asserted") implies t==(if (published.contains(s.phase) and not(displaced(s))) s.with("asserted",true) else s),
      (t.asserted and not(s.asserted)) implies e=="asserted",
      t.asserted implies (published.contains(t.phase) and held(t) and not(t.settled or t.recovered or t.foregroundClosed or t.backendClosed)),
      s.asserted implies (t.asserted==held(t)),
      (s.asserted and Set("restart","patrol","claim","publish","submit","writeStopped","stopConfirmed","recover").contains(e)) implies t==s,
      (s.asserted and Set("exited","groupExited","reboot","noSpawn","not_started").contains(e)) implies
        (t.with("asserted",false)==advance(s.with("asserted",false),e)),
      (held(s) and not(held(t))) implies (t.settled and t.foregroundClosed==registered.contains(s.phase) and
        t.backendClosed==t.backendDead and
        ((Set("abandoned","written").contains(s.phase) and e=="patrol") or
         (s.phase=="ready" and (e=="noSpawn" or (e=="not_started" and s.origin!="legacy"))) or
         (launched.contains(s.phase) and e=="exited" and not(s.opaque)) or
         (s.opaque and s.origin=="current" and groupEligible.contains(s.phase) and e=="groupExited") or
         (published.contains(s.phase) and e=="reboot" and s.boot))),
      (s.phase=="ready" and e=="noSpawn") implies t.settled,
      (s.phase=="ready" and e=="not_started") implies (t.settled==(s.origin!="legacy")),
      (launched.contains(s.phase) and e=="exited") implies (t.settled==not(s.opaque)),
      (published.contains(s.phase) and e=="groupExited") implies
        (t.settled==(s.opaque and groupEligible.contains(s.phase) and s.origin=="current")),
      (published.contains(s.phase) and e=="reboot") implies (t.settled==s.boot),
      (e=="reboot") implies (t.backendDead==s.backendDead),
      (t.recovered and not(s.recovered)) implies (s.authorized and s.settled and s.backendClosed and e=="recover"),
      (s.backendDead) implies t.backendDead,
      (s.settled) implies (t.settled and t.phase=="done"),
    }
  }
  // 未发出启动许可的租约，重启后只需原后台的确证、交接落盘和一次成功巡检。
  // 中断后的两种确证即使晚于重新巡检也不让旧操作重获发布权。
  pure def clean(s:Lease):Lease = advance(advance(s,"writeStopped"),"patrol")
  pure def progress(s:Lease):bool = {
    val lost=advance(s,"restart")
    all {
      (stopping.contains(s.phase) and s.authorized) implies {
        val confirmed=advance(advance(s,"patrol"),"stopConfirmed")
        advance(confirmed,"publish").phase=="ready"
      },
      (s.phase=="reserved") implies clean(lost).settled,
      (s.phase=="cancelled") implies clean(advance(lost,"patrol")).settled,
      (lost.phase=="uncertain" and s.mode=="child" and s.origin=="current") implies
        clean(advance(advance(lost,"cancelStop"),"patrol")).settled,
      (lost.phase=="uncertain" and s.origin=="oldWorker") implies clean(advance(lost,"verifiedUnsubmitted")).settled,
      (s.phase=="stopped" or s.phase=="writePending") implies clean(lost).backendClosed,
      (pending.contains(s.phase) and s.mode=="child" and s.origin=="current" and not(s.backendDead)) implies {
        val result=clean(advance(advance(lost,"workerFinal"),"patrol"))
        result.settled and not(result.backendClosed or result.recovered)
      },
      pending.contains(s.phase) implies
        Set("backendDead","stopConfirmed").forall(e=>{
          val confirmed=advance(advance(lost,"patrol"),e)
          val done=clean(advance(confirmed,"publish"))
          done.settled and done.backendClosed and not(done.foregroundClosed)
        }),
    }
  }
  pure def extend(xs:Set[Lease]):Set[Lease] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(12).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Lease
  var event:str
  action init = all { state'=initial, event'="init" }
  action take(e:str):bool = all { state'=advance(state,e), event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and
    reachable.forall(s=>progress(s) and events.forall(e=>legal(s,e))) and
    modes.forall(m=>reachable.exists(s=>s.mode==m and s.phase=="claimed" and s.asserted and s.boot)) and
    Set("agy","child").forall(m=>reachable.exists(s=>s.mode==m and s.foregroundClosed and not(s.authorized))) and
    modes.forall(m=>reachable.exists(s=>s.mode==m and s.phase=="claimed" and s.origin=="legacy" and s.opaque)) and
    reachable.exists(s=>s.mode=="remote" and s.settled and not(s.backendDead)))
  run remoteGroupReplayTest = init.then(take("remote")).then(take("reserve")).then(take("publish")).then(take("opaque"))
    .then(take("claim")).then(take("staleProof")).then(take("groupExited")).expect(state.phase=="claimed")
    .then(take("remoteProof")).then(take("staleGroup")).expect(state.phase=="remoteObserved" and held(state))
    .then(take("groupExited")).expect(state.settled and not(state.foregroundClosed or state.backendClosed))
  run registeredGroupReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit"))
    .then(take("stopConfirmed")).then(take("publish")).then(take("opaque")).then(take("claim")).then(take("groupExited"))
    .then(take("register")).then(take("ended")).then(take("exited")).then(take("staleGroup")).expect(held(state))
    .then(take("groupExited")).expect(state.settled and state.foregroundClosed and state.backendClosed)
  run overlapReplayTest = init.then(take("agy")).then(take("secondOpen")).then(take("reserve")).then(take("submit"))
    .then(take("patrol")).then(take("not_started")).then(take("remote")).then(take("stopConfirmed"))
    .then(take("publish")).then(take("wrongController")).then(take("staleClaim")).then(take("claim")).then(take("register"))
    .then(take("restart")).then(take("staleVerdict")).then(take("active")).then(take("exited"))
    .expect(state.foregroundClosed and state.backendClosed)
  run lostReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit")).then(take("lostReply"))
    .then(take("restart")).then(take("latePublish")).then(take("patrol")).then(take("recover")).then(take("lateHandoff"))
    .then(take("unknown")).then(take("backendDead")).then(take("writeStopped")).then(take("restart"))
    .then(take("patrol")).then(take("recover")).expect(state.recovered and state.backendClosed)
  run failedReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit")).then(take("workerRejected")).then(take("rejected"))
    .then(take("patrol")).then(take("recover")).expect(state.settled and not(state.recovered))
  run unsentReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("restart"))
    .then(take("wrongHandoff")).then(take("cancelStop")).then(take("restart")).then(take("submit")).then(take("lateHandoff"))
    .then(take("patrol")).then(take("patrol")).expect(state.settled and not(state.backendDead))
  run rejectedLostReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit"))
    .then(take("wrongWorker")).then(take("workerRejected")).then(take("lostReply")).then(take("restart"))
    .then(take("patrol")).then(take("patrol")).expect(state.settled and not(state.backendDead))
  run acceptedReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit")).then(take("workerAccepted"))
    .then(take("lostReply")).then(take("cancelStop")).then(take("rejected")).then(take("patrol"))
    .then(take("backendDead")).then(take("writeStopped")).then(take("patrol")).expect(state.backendClosed)
  run interruptTimeoutReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit"))
    .then(take("workerAccepted")).then(take("stopFailed")).then(take("cancelStop")).then(take("restart"))
    .then(take("workerFinal")).then(take("patrol")).then(take("patrol")).then(take("recover"))
    .expect(state.settled and not(state.backendDead or state.recovered))
  run partialReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit"))
    .then(take("lostReply")).then(take("workerAccepted")).then(take("cancelStop")).then(take("workerSave")).then(take("workerPartial"))
    .then(take("restart")).then(take("wrongFinal")).then(take("otherWorkerFinal")).then(take("asserted"))
    .then(take("patrol")).then(take("patrol")).expect(state.phase=="partial" and held(state) and state.record=="handoff")
  run noHandoffReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("restart"))
    .then(take("backendDead")).then(take("noHandoffFile")).then(take("patrol")).expect(state.backendClosed)
  run oldWorkerReplayTest = init.then(take("importOldWorker")).then(take("cancelStop")).then(take("rejected"))
    .then(take("patrol")).then(take("restart")).then(take("patrol")).expect(state.phase=="uncertain")
  run stopErrorReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit")).then(take("stopFailed"))
    .then(take("patrol")).then(take("staleStop")).then(take("restart")).then(take("stopConfirmed")).then(take("publish"))
    .then(take("writeStopped")).then(take("patrol")).expect(state.settled and state.backendClosed)
  run interruptedBootReplayTest = init.then(take("agy")).then(take("reserve")).then(take("submit")).then(take("reboot"))
    .then(take("patrol")).then(take("publish")).then(take("backendDead")).then(take("patrol"))
    .expect(state.settled and state.backendClosed)
  run earlyDeathReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit")).then(take("backendDead"))
    .then(take("patrol")).then(take("stopFailed")).then(take("writeStopped")).then(take("patrol"))
    .expect(state.settled and state.backendClosed)
  run stoppedReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit")).then(take("stopConfirmed"))
    .then(take("restart")).then(take("patrol")).then(take("writeStopped")).then(take("patrol")).expect(state.backendClosed)
  run successorReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit")).then(take("restart"))
    .then(take("lateHandoff")).then(take("successor")).then(take("writeStopped")).then(take("patrol"))
    .then(take("backendDead")).then(take("patrol")).then(take("recover"))
    .expect(state.settled and state.backendClosed and not(state.recovered or state.authorized))
  run successorAfterLossReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit"))
    .then(take("restart")).then(take("successor")).then(take("patrol")).then(take("workerAccepted"))
    .then(take("cancelStop")).then(take("workerSave")).then(take("asserted")).then(take("writeStopped")).then(take("patrol"))
    .expect(displaced(state) and state.phase=="handoff" and held(state))
  run successorPartialReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit"))
    .then(take("workerAccepted")).then(take("workerSave")).then(take("successor")).then(take("lostReply")).then(take("workerPartial"))
    .then(take("workerFinal")).then(take("patrol")).then(take("patrol")).then(take("recover"))
    .expect(state.settled and displaced(state) and not(state.authorized or state.backendClosed or state.recovered))
  run stoppingSuccessorReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit")).then(take("successor"))
    .then(take("patrol")).then(take("stopConfirmed")).then(take("writeStopped")).then(take("patrol")).then(take("recover"))
    .expect(state.settled and state.backendClosed and not(state.recovered or state.authorized))
  run abandonedReplayTest = init.then(take("agy")).then(take("reserve")).then(take("submit")).then(take("restart"))
    .then(take("backendDead")).then(take("stopConfirmed")).then(take("publish")).then(take("patrol")).expect(state.backendClosed)
  run reserveReplayTest = init.then(take("agy")).then(take("reserve")).then(take("revoke")).then(take("submit"))
    .then(take("patrol")).then(take("patrol")).expect(state.settled and not(state.backendClosed))
  run revokedReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit"))
    .then(take("patrol")).expect(state.phase=="stopping").then(take("stopConfirmed")).then(take("publish")).expect(state.phase=="ready")
    .then(take("claim")).then(take("revoke")).then(take("register")).then(take("exited"))
    .expect(state.foregroundClosed and not(state.authorized))
  run unstartedReplayTest = init.then(take("remote")).then(take("reserve")).then(take("publish")).then(take("ended"))
    .then(take("patrol")).then(take("not_started")).then(take("claim")).expect(state.settled and not(state.foregroundClosed))
  run remoteReplayTest = init.then(take("remote")).then(take("reserve")).then(take("publish")).then(take("claim"))
    .then(take("backendDead")).then(take("ended")).then(take("revoke")).then(take("unknown"))
    .then(take("restart")).then(take("exited")).expect(state.backendClosed and not(state.foregroundClosed))
  run upgradeReplayTest = init.then(take("importLegacyAgy")).then(take("backendDead")).then(take("ended"))
    .then(take("register")).then(take("unknown")).then(take("not_started")).then(take("patrol")).then(take("restart"))
    .then(take("reboot")).expect(state.phase=="earlyNative")
  run earlyReplayTest = init.then(take("importLegacyChild")).then(take("register")).then(take("claim"))
    .then(take("noSpawn")).then(take("exited")).then(take("reboot")).then(take("patrol"))
    .expect(state.phase=="registered" and state.origin=="legacy" and not(state.foregroundClosed))
  run legacyRemoteReplayTest = init.then(take("importLegacy")).then(take("claim")).then(take("register"))
    .then(take("backendDead")).then(take("reboot")).then(take("exited")).then(take("recover"))
    .expect(state.phase=="claimed" and state.opaque and not(state.backendClosed))
  run assertionReplayTest = init.then(take("importLegacyChild")).then(take("claim")).then(take("register"))
    .then(take("unknown")).then(take("staleAssertion")).then(take("asserted")).then(take("writeStopped"))
    .then(take("restart")).then(take("patrol")).then(take("recover")).then(take("exited"))
    .expect(state.asserted and state.phase=="registered" and held(state) and state.opaque and
      not(state.settled or state.foregroundClosed or state.backendClosed or state.recovered))
  run assertedExitReplayTest = init.then(take("child")).then(take("reserve")).then(take("arm")).then(take("submit"))
    .then(take("stopConfirmed")).then(take("publish")).then(take("claim")).then(take("register"))
    .then(take("unknown")).then(take("asserted")).then(take("restart")).then(take("patrol"))
    .expect(state.asserted and held(state) and state.phase=="registered" and state.record=="handoff")
    .then(take("exited")).expect(state.settled and state.foregroundClosed and state.backendClosed and not(state.asserted))
  run assertionBlockedReplayTest = init.then(take("importLegacy")).then(take("claim")).then(take("successor"))
    .then(take("asserted")).then(take("patrol")).expect(held(state) and displaced(state) and not(state.asserted))
  run noSpawnReplayTest = init.then(take("importLegacy")).then(take("notStartedReport")).then(take("wrongNoSpawn"))
    .then(take("not_started")).then(take("revoke")).then(take("noSpawn"))
    .expect(state.settled and not(state.authorized or state.backendClosed))
  run oldJobReplayTest = init.then(take("importOldJob")).then(take("claim")).then(take("register"))
    .then(take("reboot")).then(take("revoke")).then(take("exited"))
    .expect(state.foregroundClosed and not(state.authorized or state.boot))
  run erasedReplayTest = init.then(take("importOldJob")).then(take("claim")).then(take("register"))
    .then(take("opaque")).then(take("exited")).then(take("reboot")).then(take("patrol"))
    .expect(state.phase=="registered" and not(state.settled))
  run unmeasuredReplayTest = init.then(take("remote")).then(take("reserve")).then(take("publishUnmeasured"))
    .then(take("opaque")).then(take("claim")).then(take("exited")).then(take("reboot")).then(take("patrol"))
    .expect(state.phase=="claimed" and not(state.settled))
  run remoteBootReplayTest = init.then(take("remote")).then(take("reserve")).then(take("publish"))
    .then(take("opaque")).then(take("claim")).then(take("exited")).then(take("reboot")).then(take("recover"))
    .expect(state.settled and not(state.backendDead or state.backendClosed or state.recovered))
  // 旧窗口可能在入口回执前或后登记。撤权后两种顺序都只保留取证信息，声明阻止任何迟到的入口放行。
  run lateLegacyClaimTest = init.expect(tuples(Set("importLegacyChild","importLegacyAgy"),Set("revoke","successor")).forall(((k,e))=>{
    val old=advance(state,k)
    val lost=advance(old,e)
    val claimed=advance(lost,"claim")
    val early=advance(advance(advance(old,"register"),e),"claim")
    val declared=advance(old,"asserted")
    all {
      claimed==lost.with("phase","claimed"),
      early==advance(claimed,"register") and early==lost.with("phase","passive"),
      advance(early,"restart")==early and advance(early,"recover")==early,
      advance(declared,"claim")==declared,
    }
  }))
}
