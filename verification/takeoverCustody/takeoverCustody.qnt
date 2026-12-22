// 跟踪已交出的控制权。seat 只指签发时的资格关系；同资格的会话、端点、绑定和托管标记也能各自换代。
// takeoverExit 中 active 仅阻止释放。native 表示已验证当前原生窗口、会话及其绑定，才可授权转交。
// 资格变化不妨碍记录历史。提交前若探测快照失效须重取退出证明，提交后的回调不能恢复旧授权。
module takeoverCustody {
  type Custody = {mode:str,seat:str,enabled:bool,paused:bool,phase:str,file:str,owner:str,marker:str,
    target:str,native:bool,asserted:bool,releasePending:bool,history:bool,offline:bool,follow:str,writer:str}
  pure val modes = Set("remote","adopted","claudeAdopted","child","agy")
  pure val adopted = Set("adopted","claudeAdopted")
  pure val seats = Set("pair","room","promoted","left","archived","unpaired","rejoined")
  pure val controls = Set("enabled","disabled","paused","resumed")
  pure val settings = tuples(Set(true,false),Set(true,false))
  pure val drift = Set("newBinding","newEndpoint","upgradeMoved","ownerChanged","successor","markerReplaced","markerMissing")
  pure val changes = Set("promote","unpair","restore","leave","archive","join","upgradeRejoined",
    "switch","secondWindow","backgroundRegister","release","nativeBound","wrapperOnly")
  pure val writes = Set("ordered","freshRead","writerExited","wrongWriter","oldRead","newConnection","enqueued","staleRelease")
  pure val events = changes.union(drift).union(controls).union(writes)
    .union(Set("verified","staleProof","writeStopped","crash","patrol","commit","followUp","asserted","wrongLease"))
  pure def start(mode:str,seat:str):Custody = {
    mode:mode,seat:seat,enabled:true,paused:false,phase:"active",file:if (mode=="child") "user" else "none",
    owner:if (adopted.contains(mode)) "temporary" else "managed",
    marker:if (adopted.contains(mode)) "own" else "none",target:"original",
    native:true,asserted:false,releasePending:false,history:false,offline:false,follow:"none",writer:"clear"
  }
  pure def original(s:Custody):bool = Set("pair","room","promoted").contains(s.seat)
  pure def detached(s:Custody):bool = Set("left","archived","unpaired").contains(s.seat)
  pure def active(s:Custody):bool = not(Set("done","transferred").contains(s.phase))
  pure def exact(s:Custody):bool = s.target=="original" and s.owner!="other" and s.marker!="foreign"
  // 结束通知只限制活动授权。未指定切换原因时，另有本次原窗口的退出证明才可按原绑定归还。
  pure val reasons=Set("unknown","reset","switch","fork")
  pure def ending(previous:str,reason:str):str =
    if (previous=="unknown") reason else previous
  pure def allowed(s:Custody):bool = original(s) and exact(s) and s.enabled and not(s.paused)
  pure def handBack(s:Custody):bool = s.owner=="temporary" and s.marker=="own" and exact(s) and s.seat!="rejoined"
  pure def transferable(s:Custody):bool =
    s.phase=="active" and not(s.asserted) and s.writer=="clear" and allowed(s) and Set("remote","adopted","agy").contains(s.mode) and
      (s.owner=="managed" or handBack(s))
  pure def release(s:Custody):Custody = { ...s,owner:"released",marker:"none",releasePending:false,
    phase:if (s.mode=="agy") "transferred" else s.phase }
  pure def settle(s:Custody):Custody = {
    val managed=s.owner=="managed" or handBack(s)
    // 离房仍可交还原托管权。只对尚属原席位、未暂停且没有后继的成员写离线，不代替用户恢复协作。
    { ...s,phase:"done",asserted:false,history:true,releasePending:false,
      marker:if (handBack(s)) "none" else s.marker,owner:if (handBack(s)) "managed" else s.owner,
      offline:original(s) and exact(s) and managed and not(s.paused) and s.mode!="remote",
      follow:if (managed and allowed(s) and s.seat!="promoted" and s.writer=="clear") "queued" else "none" }
  }
  pure def move(s:Custody,e:str):Custody = {
    val seat=s.seat
    if (s.phase=="transferred" or s.follow=="applied") s
    else if (e=="enabled" or e=="disabled") s.with("enabled",e=="enabled")
    else if (e=="paused" or e=="resumed") s.with("paused",e=="paused")
    else if (e=="unpair" and seat=="pair") s.with("seat","unpaired")
    else if (e=="restore" and seat=="unpaired" and not(active(s))) s.with("seat","pair")
    else if (e=="promote" and seat=="pair") s.with("seat","promoted")
    else if (Set("room","promoted").contains(seat) and Set("leave","archive").contains(e))
      s.with("seat",if (e=="archive") "archived" else "left")
    // 升级已有的重入不撤销，新入口则等本次接管结束。其他会话独立登记。
    else if (detached(s) and (e=="upgradeRejoined" or (e=="join" and not(active(s))))) s.with("seat","rejoined")
    else if (e=="markerReplaced") s.with("marker","foreign")
    else if (e=="markerMissing") s.with("marker","none")
    else if (e=="ownerChanged") s.with("owner","other")
    else if (e=="successor") { ...s,target:"successor",file:if (s.mode=="child") "different" else s.file }
    else if (Set("newEndpoint","newBinding","upgradeMoved").contains(e) or
      (e=="switch" and (s.owner=="released" or not(active(s))))) s.with("target",e)
    else if (s.phase=="done") {
      if (e=="followUp" and s.follow=="queued") s.with("follow","applied") else s
    }
    else if (e=="wrapperOnly" and s.phase=="active") s.with("native",false)
    // 只在原租约上记下声明。巡检仍可重新观察到原生活体，转交和归还都不能以声明为凭据。
    else if (e=="asserted" and s.phase=="active" and exact(s) and not(s.native or s.releasePending) and s.writer=="clear")
      s.with("asserted",true)
    else if (e=="writerExited" and s.writer!="clear") s.with("native",false)
    else if (e=="release" and transferable(s)) {
      if (s.native) release(s) else if (s.mode=="agy") s.with("releasePending",true) else s
    }
    else if (e=="nativeBound" and s.phase=="active" and allowed(s)) {
      val bound=s.with("native",true)
      if (s.releasePending and transferable(bound)) release(bound) else bound
    }
    // verified 只来自另行取得的原代次退出或重启确证。patrol 表示本次巡检仍无新证据。
    else if (e=="verified") { ...s,phase:"proven",native:false }
    else if (e=="crash") s.with("phase","active").with("native",false)
    else if (e=="writeStopped" and s.phase=="proven" and s.file=="user") s.with("file","stopped")
    else if (e=="commit" and s.phase=="proven" and s.file!="user") settle(s)
    else s
  }
  // 窗口在用时不得靠屏障或读回结清。迟到的精确入队回执可以持久化，
  // 接班后仍须在原写入代次重新核对顺序和实况。仅失去连接不能当成写入进程退出。
  pure def ordered(s:Custody):bool = Set("ordered","durableOrder").contains(s.writer)
  pure def durable(s:Custody):bool = Set("enqueued","durableOrder").contains(s.writer)
  pure def writerStep(s:Custody,e:str):str = {
    if (s.writer=="clear" or e=="writerExited") "clear"
    else if (e=="crash" or e=="newConnection" or drift.contains(e)) (if (durable(s)) "enqueued" else "unknown")
    else if (e=="enqueued") (if (ordered(s)) "durableOrder" else "enqueued")
    else if (active(s)) s.writer
    else if (e=="ordered" and s.writer=="submitted") "ordered"
    else if (e=="ordered" and s.writer=="enqueued") "durableOrder"
    else if (e=="freshRead" and ordered(s)) "clear"
    else s.writer
  }
  pure def advance(s:Custody,e:str):Custody = {
    val n=move(s,e)
    // 等待期间失去权限后，即使恢复到相同编号，也须重新发起。绑定、端点变化需重新观察。
    val t=if (s.phase=="proven" and drift.contains(e) and n!=s) n.with("phase","active") else n
    { ...t,writer:writerStep(s,e),releasePending:t.releasePending and transferable(t) and t.seat==s.seat,
      follow:if (t.follow=="queued" and (not(allowed(t)) or t.seat=="promoted")) "none" else t.follow }
  }
  pure def legal(s:Custody,e:str):bool = {
    val t=advance(s,e)
    val matching=s.seat!="rejoined" and s.target=="original" and s.marker=="own" and s.owner=="temporary"
    all {
      Set("staleProof","secondWindow","backgroundRegister","wrongLease","wrongWriter","oldRead","staleRelease","patrol").contains(e) implies t==s,
      (e=="asserted" and t!=s) implies (s.phase=="active" and exact(s) and not(s.native or s.releasePending) and
        s.writer=="clear" and t==s.with("asserted",true)),
      (t.asserted and not(s.asserted)) implies e=="asserted",
      t.asserted implies (active(t) and not(t.history or t.offline or t.releasePending or transferable(t)) and t.follow=="none"),
      s.asserted implies (t.asserted==active(t)),
      (s.asserted and Set("release","asserted","followUp").contains(e)) implies t==s,
      (s.asserted and s.phase=="active" and Set("writeStopped","commit").contains(e)) implies t==s,
      (s.asserted and e=="nativeBound" and s.phase=="active" and allowed(s)) implies (t.native and t.owner==s.owner),
      (active(s) and (e=="join" or e=="restore" or (e=="switch" and s.owner!="released"))) implies t==s,
      (e=="promote" and s.seat=="pair" and active(s)) implies (t.seat=="promoted" and t.owner==s.owner and t.phase==s.phase),
      (s.file=="different") implies t.file=="different",
      (s.file!=t.file and t.file=="stopped") implies (s.phase=="proven" and e=="writeStopped" and s.file=="user"),
      (e=="crash") implies (s.file==t.file and s.owner==t.owner and s.marker==t.marker and s.history==t.history),
      (e!="enabled" and e!="disabled") implies s.enabled==t.enabled,
      (e!="paused" and e!="resumed") implies s.paused==t.paused,
      (not(t.enabled) or t.paused or not(original(t))) implies
        (not(transferable(t) or t.releasePending) and t.follow!="queued"),
      (s.seat!=t.seat) implies not(t.releasePending),
      (not(s.releasePending) and e!="release") implies not(t.releasePending),
      (t.owner=="managed" and s.owner!="managed") implies (matching and e=="commit"),
      (s.writer!="clear") implies (not(t.releasePending) and t.owner!="released" and t.follow=="none"),
      (active(s) and Set("ordered","freshRead").contains(e)) implies t==s,
      (s.writer!="clear" and t.writer=="clear") implies (e=="writerExited" or (not(active(s)) and ordered(s) and e=="freshRead")),
      (s.writer!="clear" and e=="writerExited") implies (t.writer=="clear" and not(t.native) and t.owner==s.owner),
      (s.writer!="clear" and Set("crash","newConnection").contains(e)) implies
        (t.writer==(if (durable(s)) "enqueued" else "unknown")),
      (s.owner!="released" and t.owner=="released") implies (allowed(s) and s.phase=="active" and not(s.asserted) and s.writer=="clear" and
        ((e=="release" and s.native) or (e=="nativeBound" and s.releasePending and s.mode=="agy"))),
      (t.phase=="transferred") implies (t.owner=="released" and not(t.history or t.offline) and t.mode=="agy"),
      (active(s) and not(active(t)) and t.phase!="transferred") implies
        (e=="commit" and s.phase=="proven" and t.history and t.file!="user" and
          t.seat==s.seat and t.file==s.file and t.target==s.target and
          t.marker==(if (matching) "none" else s.marker) and
          t.owner==(if (matching) "managed" else s.owner) and
          t.offline==(original(s) and s.target=="original" and s.marker!="foreign" and
            not(s.paused) and t.owner=="managed" and s.mode!="remote")),
      (t.history and not(s.history)) implies (s.phase=="proven" and t.phase=="done"),
      s.history implies (t.history and not(active(t))),
      (s.history and s.follow=="none") implies t.follow=="none",
      (t.follow=="applied" and s.follow!="applied") implies (s.history and e=="followUp" and allowed(s) and s.owner=="managed" and s.seat!="promoted"),
      (s.phase=="proven" and s.file!="user" and e=="commit") implies t.history,
    }
  }
  pure def drain(s:Custody):Custody = advance(advance(advance(s,"verified"),"writeStopped"),"commit")
  // 结束通知既不授权活动操作，也不证明退出。sameGeneration 包含精确原绑定和无待定上下文。
  pure def originalEnd(s:Custody):bool =
    if (adopted.contains(s.mode)) handBack(s)
    else s.mode=="child" and s.owner=="managed" and s.marker=="none" and s.seat!="rejoined" and exact(s)
  pure def ended(s:Custody,reason:str,sameGeneration:bool):Custody =
    if (reason=="unknown" and sameGeneration and originalEnd(s))
      (if (s.phase=="proven") s else s.with("target","endedOriginal"))
    else s.with("target","transitioning")
  // 只为声明、静默复查和客观退出结算识别原绑定，活动检查仍看到 endedOriginal。
  pure def settlementView(s:Custody):Custody = {
    val prior=s.with("target","original")
    if (s.target=="endedOriginal" and originalEnd(prior)) prior else s
  }
  pure def declareEnded(s:Custody):Custody =
    if (advance(settlementView(s),"asserted").asserted) s.with("asserted",true) else s
  // 在静默期内失去资格对应 takeoverResume 的 successor，先撤销接续资格，再处理下一次采样。
  pure def mayResume(s:Custody):bool =
    s.asserted and s.phase=="active" and not(s.native) and s.writer=="clear" and
      allowed(settlementView(s)) and originalEnd(settlementView(s))
  pure def withWriter(m:str,k:str):Custody = start(m,k).with("writer","submitted")
  pure def writerCase(m:str,k:str):bool = {
    val s=withWriter(m,k)
    val ack=advance(s,"enqueued")
    val lost=advance(s,"newConnection")
    val exited=advance(lost,"writerExited")
    val bound=advance(exited,"nativeBound")
    all {
      Set(s,ack,lost).forall(t=>{
        val crashed=advance(t,"crash")
        events.forall(e=>legal(t,e) and legal(drain(t),e)) and advance(t,"release")==t and
          drain(t).follow=="none" and active(crashed) and advance(crashed,"asserted")==crashed
      }),
      Set("crash","newConnection").forall(e=>Set(s,ack).forall(t=>{
        val proof=advance(drain(t),"ordered")
        val reset=advance(proof,e)
        val renewed=advance(reset,"ordered")
        ordered(proof) and events.forall(a=>legal(proof,a) and legal(reset,a)) and
          advance(proof,"freshRead").writer=="clear" and advance(reset,"freshRead")==reset and
          (advance(renewed,"freshRead").writer=="clear")==durable(t)
      })),
      exited.writer=="clear" and not(exited.native or exited.releasePending) and advance(exited,"release")==exited,
      advance(bound,"staleRelease")==bound and advance(bound,"release").owner=="released",
    }
  }
  // 均从同一份待转交请求或已排队的跟进工作出发，复核权限撤销后再开启的两种顺序。
  pure def controlsCase(s:Custody):bool = {
    val both=advance(advance(s,"disabled"),"paused")
    val off=advance(both,"resumed")
    val paused=advance(both,"enabled")
    val resumed=advance(paused,"resumed")
    all {
      both==advance(advance(s,"paused"),"disabled") and both.paused and not(both.enabled),
      paused.enabled and paused.paused and not(off.enabled or off.paused),
      resumed==advance(off,"enabled") and resumed.enabled and not(resumed.paused),
      Set(both,off,paused,resumed).forall(t=>
        not(t.releasePending) and t.follow=="none" and advance(t,"followUp")==t and
        advance(t,"nativeBound").owner==s.owner and controls.forall(e=>legal(t,e))),
    }
  }
  pure def boundary(s:Custody):bool = {
    val proven=advance(s,"verified")
    val saved=advance(proven,"writeStopped")
    val closed=drain(s)
    all {
      closed.history, not(active(closed)), drain(advance(saved,"crash"))==closed, drain(closed)==closed,
      events.forall(e=>legal(s,e) and legal(proven,e) and legal(saved,e) and legal(closed,e)),
      drift.forall(e=>{
        val changed=advance(saved,e)
        val result=drain(changed)
        result.history and (changed.marker!="foreign" or result.marker=="foreign") and
          ((changed.target=="original" and changed.owner!="other") or
            (result.owner==changed.owner and result.marker==changed.marker and not(result.offline) and result.follow=="none"))
      }),
    }
  }
  var state:Custody
  var event:str
  action startAt(mode:str,seat:str):bool = all { state'=start(mode,seat), event'="init" }
  action existingWrite = all { state'=withWriter("adopted","room"), event'="init" }
  action init = startAt("child","pair")
  action take(e:str):bool = all { state'=advance(state,e), event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run boundaryTest = init.expect(tuples(modes,seats,settings).forall(((m,k,c))=>
    boundary(start(m,k).with("enabled",c._1).with("paused",c._2))))
  run permanentTest = init.expect(tuples(seats,settings).forall(((k,c))=>
    boundary(advance(start("remote","room"),"release").with("seat",k).with("enabled",c._1).with("paused",c._2))))
  run writerTest = init.expect(tuples(Set("remote","adopted"),Set("room","pair")).forall(((m,k))=>writerCase(m,k)))
  run sessionEndTest = init.expect(tuples(modes,reasons,reasons).forall(((m,first,last))=>{
    val s=start(m,"room")
    val t=advance(s,"verified")
    val reason=ending(first,last)
    val terminal=ended(t,reason,true)
    val lost=advance(s,"crash")
    val reported=ended(lost,reason,true)
    val declared=declareEnded(reported)
    val accept=Set("child","adopted","claudeAdopted").contains(m) and first=="unknown" and last=="unknown"
    all {
      not(allowed(ended(s,reason,true)) or transferable(ended(s,reason,true))),
      declared.asserted==accept and not(declared.history or transferable(declared)) and declared.follow=="none",
      not(declareEnded(ended(s,reason,true)).asserted or declareEnded(ended(lost,reason,false)).asserted),
      mayResume(declared)==accept and drain(settlementView(declared))==drain(terminal),
      Set("reset","switch","fork").forall(r=>not(mayResume(ended(declared,r,true)))),
      not(mayResume(ended(declared,reason,false))),
      Set("successor","newBinding","newEndpoint","ownerChanged","markerReplaced").forall(e=>
        not(declareEnded(advance(reported,e)).asserted or mayResume(advance(declared,e)))),
      not(declareEnded(advance(advance(reported,"leave"),"upgradeRejoined")).asserted),
      adopted.contains(m) implies not(declareEnded(advance(reported,"markerMissing")).asserted or
        declareEnded(ended(advance(release(s),"crash"),reason,true)).asserted),
      drain(ended(t,reason,false)).follow=="none",
      (drain(terminal).follow=="queued")==accept,
      adopted.contains(m) implies ((drain(terminal).owner=="managed")==accept),
      Set("disabled","paused","leave","successor","newBinding","newEndpoint").forall(e=>drain(advance(terminal,e)).follow=="none"),
    }
  }))
  run assertionTest = init.expect(modes.forall(m=>{
    val s=start(m,"room")
    val lost=advance(s,"crash")
    val t=advance(lost,"asserted")
    val rebound=advance(t,"nativeBound")
    val proven=advance(t,"verified")
    val saved=advance(proven,"writeStopped")
    all {
      advance(s,"asserted")==s and advance(lost,"wrongLease")==lost,
      not(advance(advance(lost,"successor"),"asserted").asserted),
      legal(lost,"asserted") and t==lost.with("asserted",true) and advance(t,"crash")==t,
      rebound.native and rebound.asserted and advance(rebound,"release")==rebound,
      Set(t,rebound,proven,saved).forall(a=>events.forall(e=>legal(a,e))),
      drain(t)==drain(lost) and drain(advance(saved,"crash"))==drain(lost),
      drift.forall(e=>drain(advance(t,e))==drain(advance(lost,e))),
    }
  }))
  run queuedWriterReplayTest = existingWrite.then(take("enqueued")).then(take("release")).then(take("freshRead"))
    .then(take("ordered")).then(take("freshRead")).then(take("release")).expect(state.writer=="enqueued" and state.owner=="temporary")
    .then(take("verified")).then(take("commit")).then(take("ordered")).then(take("newConnection"))
    .then(take("freshRead")).expect(state.writer=="enqueued").then(take("ordered")).then(take("oldRead"))
    .then(take("freshRead")).then(take("staleRelease")).expect(state.writer=="clear" and state.owner=="managed" and state.follow=="none")
  run lostWriterReplayTest = existingWrite.then(take("ordered")).then(take("crash")).then(take("asserted")).then(take("nativeBound"))
    .then(take("ordered")).then(take("freshRead")).then(take("release")).then(take("wrongWriter"))
    .then(take("writerExited")).then(take("release")).expect(state.owner=="temporary" and not(state.native))
    .then(take("nativeBound")).then(take("release")).expect(state.owner=="released")
  run assertedReplayTest = startAt("adopted","pair").then(take("crash")).then(take("wrongLease")).then(take("asserted"))
    .then(take("crash")).then(take("patrol")).then(take("nativeBound")).then(take("release"))
    .expect(state.asserted and active(state) and state.owner=="temporary" and not(state.history or state.offline) and state.follow=="none")
    .then(take("verified")).then(take("commit")).then(take("followUp"))
    .expect(not(state.asserted) and state.history and state.offline and state.owner=="managed" and state.follow=="applied")
  run controlsTest = init.expect(Set("pair","room").forall(k=>{
    val pending=advance(advance(start("agy",k),"wrapperOnly"),"release")
    pending.releasePending and controlsCase(pending) and events.forall(e=>legal(pending,e)) and
      modes.forall(m=>{
        val queued=drain(start(m,k))
        queued.follow=="queued" and controlsCase(queued)
      })
  }))
  run promotedReplayTest = init.then(take("promote")).then(take("switch")).then(take("secondWindow"))
    .then(take("verified")).then(take("writeStopped")).then(take("crash")).then(take("commit"))
    .then(take("verified")).then(take("writeStopped")).then(take("commit")).then(take("followUp"))
    .expect(state.history and state.offline and state.follow=="none")
  run departureReplayTest = startAt("adopted","room").then(take("leave")).then(take("join")).then(take("disabled"))
    .then(take("crash")).then(take("verified")).then(take("commit")).then(take("followUp"))
    .expect(state.owner=="managed" and not(state.offline) and state.follow=="none")
  run restoreReplayTest = startAt("claudeAdopted","pair").then(take("unpair")).then(take("verified")).then(take("commit"))
    .then(take("restore")).then(take("followUp")).expect(state.history and state.owner=="managed" and state.follow=="none")
  run rejoinReplayTest = startAt("adopted","pair").then(take("unpair")).then(take("restore")).then(take("upgradeRejoined"))
    .then(take("staleProof")).then(take("verified")).then(take("commit")).then(take("followUp"))
    .expect(state.history and state.owner=="temporary" and state.follow=="none")
  run pauseReplayTest = startAt("agy","room").then(take("paused")).then(take("release"))
    .then(take("verified")).then(take("commit")).then(take("enabled")).then(take("followUp"))
    .expect(state.paused and not(state.offline) and state.follow=="none")
  run disabledPauseReplayTest = startAt("agy","room").then(take("wrapperOnly")).then(take("release"))
    .then(take("paused")).then(take("disabled")).then(take("enabled")).then(take("nativeBound"))
    .then(take("verified")).then(take("commit")).then(take("resumed")).then(take("followUp"))
    .expect(state.owner=="managed" and state.history and not(state.offline) and state.follow=="none")
  run pausedDisableReplayTest = init.then(take("disabled")).then(take("paused")).then(take("resumed"))
    .then(take("verified")).then(take("writeStopped")).then(take("commit")).then(take("followUp"))
    .expect(not(state.enabled) and state.offline and state.follow=="none")
  run detachedSuccessorReplayTest = startAt("adopted","room").then(take("archive")).then(take("verified"))
    .then(take("successor")).then(take("commit")).then(take("verified")).then(take("commit")).then(take("followUp"))
    .expect(state.history and state.owner=="temporary" and state.marker=="own" and state.follow=="none")
  run successorReplayTest = startAt("child","room").then(take("verified")).then(take("successor")).then(take("writeStopped"))
    .then(take("crash")).then(take("verified")).then(take("commit")).then(take("followUp"))
    .expect(state.history and state.file=="different" and not(state.offline))
  run foreignReplayTest = startAt("claudeAdopted","room").then(take("backgroundRegister")).then(take("verified"))
    .then(take("newBinding")).then(take("markerReplaced")).then(take("commit")).then(take("verified")).then(take("commit"))
    .expect(state.history and state.owner=="temporary" and state.marker=="foreign" and not(state.offline))
  run changedReplayTest = startAt("child","room").then(take("archive")).then(take("upgradeMoved")).then(take("verified"))
    .then(take("writeStopped")).then(take("commit")).expect(state.history and state.file=="stopped" and not(state.offline))
  run releaseReplayTest = startAt("remote","pair").then(take("wrapperOnly")).then(take("release")).then(take("nativeBound"))
    .then(take("release")).then(take("switch")).then(take("verified")).then(take("commit")).then(take("followUp"))
    .expect(state.owner=="released" and state.history and state.follow=="none")
  run transferReplayTest = startAt("agy","room").then(take("wrapperOnly")).then(take("release")).then(take("nativeBound"))
    .then(take("verified")).then(take("commit")).expect(state.phase=="transferred" and not(state.history))
  run blockedTransferReplayTest = startAt("agy","room").then(take("wrapperOnly")).then(take("release")).then(take("paused"))
    .then(take("resumed")).then(take("nativeBound")).expect(state.owner=="managed" and not(state.releasePending))
  run detachedTransferReplayTest = startAt("agy","pair").then(take("wrapperOnly")).then(take("release"))
    .then(take("unpair")).then(take("upgradeRejoined")).then(take("nativeBound")).then(take("verified")).then(take("commit"))
    .expect(state.history and state.owner=="managed" and not(state.releasePending) and state.follow=="none")
  run returnReplayTest = startAt("adopted","room").then(take("switch")).then(take("verified")).then(take("commit"))
    .then(take("followUp")).expect(state.owner=="managed" and state.offline and state.follow=="applied")
  run raceReplayTest = startAt("remote","room").then(take("verified")).then(take("commit")).then(take("successor"))
    .then(take("followUp")).expect(state.follow=="none")
  // 显式选择和登记都可能与巡检同时进入 returnTakeover。这里只展开临时采用后的旧 Codex 后台回收。
  // epoch 表示前台登记代次，image 表示同一窗口补全的观察信息。retirementChecked 随租约落盘。
  // checking 和 stopping 是同一进程内互斥的两个阶段，分别在不可逆操作之前和之后。calls 只计调用次数。
  type StopLease = {id:int,epoch:int,image:str,backend:bool,retirementChecked:bool}
  type Retirement = {lease:StopLease,custody:Custody,checking:Set[int],stopping:Set[int],calls:int}
  pure def adoption(k:str):Retirement = {
    lease:{id:1,epoch:1,image:"issued",backend:true,retirementChecked:false},custody:start("adopted",k),
    checking:Set(),stopping:Set(),calls:0
  }
  pure def busy(s:Retirement,id:int):bool = s.checking.contains(id) or s.stopping.contains(id)
  pure def authorized(s:Retirement):bool = {
    val c=s.custody
    c.phase=="active" and c.mode=="adopted" and s.lease.backend and not(c.asserted) and
      c.writer=="clear" and allowed(c) and handBack(c)
  }
  // 只消费本次重新取得的前台证据。旧后台已停止本身不说明前台已退出。
  pure val observations=Set("enriched","unknown","exited")
  pure def observe(s:Retirement,e:str):Retirement = {
    val c=if (e=="exited") drain(s.custody)
      else advance(s.custody,if (e=="enriched") "nativeBound" else "wrapperOnly")
    { ...s,lease:s.lease.with("image",e),custody:c }
  }
  pure def returnWindow(s:Retirement,id:int,e:str):Retirement =
    if (id!=s.lease.id or s.custody.phase!="active" or busy(s,id)) s
    else if (not(s.lease.retirementChecked) and authorized(s))
      { ...s,lease:s.lease.with("retirementChecked",true),checking:s.checking.union(Set(id)),calls:s.calls+1 }
    else observe(s,e)
  // 即使还持有互斥，也要核对整份租约、当前授权、引用和适配器的原代次独占证明。
  pure def stopOld(s:Retirement,saved:StopLease,referenced:bool,exclusive:bool):Retirement =
    if (s.checking.contains(saved.id) and saved==s.lease and authorized(s) and not(referenced) and exclusive)
      { ...s,checking:s.checking.exclude(Set(saved.id)),stopping:s.stopping.union(Set(saved.id)) }
    else s
  // releaseRuntime 返回、保留旧后台或捕获 session_changed 后重新观察。其他异常由下次巡检接续。
  pure def finishStop(s:Retirement,id:int,e:str):Retirement = {
    val t={ ...s,checking:s.checking.exclude(Set(id)),stopping:s.stopping.exclude(Set(id)) }
    if (busy(s,id) and id==s.lease.id and e!="throw") observe(t,e) else t
  }
  pure def restartStop(s:Retirement):Retirement =
    { ...s,checking:Set(),stopping:Set(),custody:advance(s.custody,"crash") }

  run adoptedRetirementTest = init.expect(Set("pair","room").forall(k=>{
    val initial=adoption(k)
    val held=returnWindow(initial,1,"exited")
    val sent=stopOld(held,held.lease,false,true)
    all {
      held.lease==initial.lease.with("retirementChecked",true) and held.checking==Set(1) and held.calls==1,
      held.custody==initial.custody and sent.stopping==Set(1) and sent.checking==Set(),
      // 负例对照：允许嵌套观察补全同一租约会撤销停止，直接消费退出还会提前交还托管权。
      observations.forall(e=>{
        val early=observe(held,e)
        val done=finishStop(sent,1,e)
        all {
          early.lease!=held.lease and stopOld(early,held.lease,false,true)==early,
          (e=="exited") implies early.custody.owner=="managed",
          returnWindow(held,1,e)==held and returnWindow(sent,1,e)==sent,
          not(busy(done,1)) and done.calls==1 and done.lease.image==e,
          done.custody.history==(e=="exited") and done.custody.native==(e=="enriched"),
          returnWindow(done,1,"exited").calls==1,
        }
      }),
      // 可在停止提交前后任意中断。异常和重启都不能永久挡住巡检，也不能再调用 releaseRuntime。
      Set(held,sent).forall(s=>Set(finishStop(s,1,"throw"),restartStop(s)).forall(t=>{
        val waiting=returnWindow(t,1,"unknown")
        val closed=returnWindow(waiting,1,"exited")
        all {
          not(busy(t,1) or t.custody.history) and t.lease==held.lease,
          stopOld(t,held.lease,false,true)==t and finishStop(t,1,"exited")==t,
          waiting.lease.image=="unknown" and not(waiting.custody.history),
          closed.calls==1 and closed.custody.history and closed.custody.owner=="managed",
        }
      })),
    }
  }))
  run adoptedStopGuardTest = init.expect({
    val initial=adoption("room")
    val held=returnWindow(initial,1,"unknown")
    val c=initial.custody
    val changed=drift.union(Set("leave","archive","paused","disabled")).map(e=>advance(c,e))
      .union(Set(c.with("seat","rejoined"),c.with("asserted",true),withWriter("adopted","room"),start("claudeAdopted","room")))
    // 同一前台真正换代仍会改写租约，不能按重复登记忽略。
    val renewed=held.with("lease",held.lease.with("epoch",2))
    val retained=finishStop(renewed,1,"unknown")
    val other=held.with("lease",initial.lease.with("id",2))
    val both=returnWindow(other,2,"unknown")
    val successor=finishStop(both,1,"exited")
    all {
      not(returnWindow(initial.with("lease",initial.lease.with("backend",false)),1,"unknown").lease.retirementChecked),
      changed.forall(x=>{
        val moved=held.with("custody",x)
        returnWindow(initial.with("custody",x),1,"unknown").calls==0 and stopOld(moved,held.lease,false,true)==moved
      }),
      stopOld(renewed,held.lease,false,true)==renewed and not(busy(retained,1) or retained.custody.native),
      retained.lease==renewed.lease.with("image","unknown") and returnWindow(retained,1,"enriched").calls==1,
      stopOld(held,held.lease,true,true)==held and stopOld(held,held.lease,false,false)==held,
      // 后继租约可独立开始。旧调用的 finally 只能撤下原编号，不能观察或结清后继。
      both.checking==Set(1,2) and both.calls==2 and stopOld(both,held.lease,false,true)==both,
      successor==both.with("checking",Set(2)) and returnWindow(successor,2,"exited")==successor,
      stopOld(successor,successor.lease,false,true).stopping==Set(2),
    }
  })

  // 登记只能延续经过核验的前台代次。后台停止中的回调、普通窗口和裸端点更新不能签发前台快照。
  pure def registerChild(s:Custody,issued:Set[str],ready:bool,source:str):Set[str] =
    if (s.phase=="active" and s.native and ready and original(s) and exact(s) and source=="reload")
      issued.union(Set("new"))
    else issued
  run childRegistrationTest = init.expect(tuples(seats,Set(true,false)).forall(((k,ready))=>{
    val s=start("child",k)
    val issued=Set("first")
    val reload=registerChild(s,issued,ready,"reload")
    all {
      reload.contains("first") and reload.contains("new")==(ready and original(s)),
      registerChild(s,reload,ready,"reload")==reload,
      Set("backgroundRegister","secondWindow","newEndpoint").forall(e=>registerChild(s,issued,ready,e)==issued),
      Set("newBinding","newEndpoint","upgradeMoved","successor","verified","wrapperOnly").forall(e=>
        registerChild(advance(s,e),issued,ready,"reload")==issued),
    }
  }))
}
