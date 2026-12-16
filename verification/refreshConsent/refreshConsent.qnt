// 用户只接受状态行中列出的同次不确定结果。令牌绑定完整事实，更新后的事实必须重新展示。
// 每个实例代表一个托管后台，外部空闲、队列、工作负载和权限由原生提交门禁同时证明。
// accepted 表示已明确接受风险，不是已送达；unknown 永远不改写为已读或可重发。
// 拒绝、取消和进程交接不触发重试。停止提交后只走同会话恢复路径。
module refreshConsent {
  // 选定一次展示的令牌和一个请求作观察对象。令牌与请求各自的等价类独立，
  // 过期令牌可以在下一次展示后抵达，已撤销的请求也可以在新请求登记后提交。
  // hard 独立于消息和唤醒，idle 代表整组都已空闲。通知位 1、2 代表两位原发送人。
  type State = {phase:str,kind:str,hard:bool,origins:int,notice:int}
  pure val initial = {phase:"waiting",kind:"none",hard:false,origins:3,notice:0}
  pure val kinds = Set("none","unknown","continuation","wake","mixed")
  pure val blockers = Set("sending","queued","child","held","unsentContinuation","work","busy","permissions","question","untrusted","window")
  // 轮询时间、没有新证据的巡检、根会话尚未尝试的本地积压都不改变用户看到的风险。
  // recheck 表示低频核验再次返回同一风险，期间原授权仍绑定同一份证据，不允许并行提交。
  pure val stale = Set("poll","backlog","patrol","recheck","oldFailure","oldUser","oldSubmit","oldComplete","wrong","partner","auto","retry","probeError")
  pure val changed = Set("change","join","receipt")
  pure val events = kinds.union(blockers).union(stale).union(changed).union(Set("fail","show","user","submit",
    "idle","abort","handoff","restart","verified","intact","leaveA","leaveB","commit","lost","beforeStop"))
  pure def revoke(s:State):State = s.with("phase","waiting")
  pure def pinned(s:State):bool = Set("submitted","accepted","superseded").contains(s.phase)
  pure def affected(s:State):int = if(s.kind=="mixed") s.origins else s.origins%2
  pure def advance(s:State,e:str):State =
    if (s.phase=="accepted" or s.phase=="superseded") s
    else if (pinned(s)) {
      if (e=="change" or e=="join") s.with("phase","superseded")
      else if (e=="leaveA") s.with("origins",s.origins-s.origins%2)
      else if (e=="leaveB") s.with("origins",s.origins%2)
      else if (s.phase=="submitted" and e=="verified") s.with("phase","accepted").with("notice",affected(s))
      else s
    }
    else if (s.phase=="committing" and Set("restart","handoff","lost").contains(e)) s.with("phase","interrupted")
    else if (s.phase=="committing" or s.phase=="interrupted") {
      // 结果丢失时仍记录新的阻挡。任何事实变化都禁止旧命令提交，解除占用需原请求的否定证明。
      if (e=="verified") s.with("phase","superseded")
      else if (e=="intact" or e=="beforeStop") revoke(s)
      else if (blockers.contains(e)) s.with("phase","interrupted").with("hard",true)
      else if (kinds.contains(e) or changed.contains(e)) s.with("phase","interrupted").with("kind",if(kinds.contains(e)) e else "none")
      else if (s.phase=="committing" and e=="submit") s.with("phase","submitted")
      else s
    }
    else if (kinds.contains(e)) revoke(s).with("kind",e)
    else if (changed.contains(e) or e=="handoff" or e=="restart") revoke(s)
    else if (blockers.contains(e)) revoke(s).with("hard",true)
    else if (e=="idle") s.with("hard",false)
    else if (e=="fail" and s.phase=="waiting" and not(s.hard) and s.kind!="none") s.with("phase","failed")
    else if (e=="show" and s.phase=="failed") s.with("phase","offer")
    else if (e=="user" and s.phase=="offer") s.with("phase","reserved")
    else if (e=="abort" and s.phase=="reserved") revoke(s)
    else if (e=="commit" and s.phase=="reserved") s.with("phase","committing")
    else s
  pure def legal(s:State,e:str):bool = {
    val t = advance(s,e)
    all {
      (t.phase=="submitted" and s.phase!="submitted") implies (s.phase=="committing" and e=="submit" and not(s.hard)),
      (t.phase=="committing" and s.phase!="committing") implies (s.phase=="reserved" and e=="commit" and not(s.hard)),
      (t.phase=="reserved" and s.phase!="reserved") implies (e=="user" and s.phase=="offer"),
      (s.phase=="submitted" and not(Set("change","join","verified").contains(e))) implies t.phase=="submitted",
      (s.phase=="accepted" or s.phase=="superseded") implies t==s,
      (not(kinds.contains(e) or changed.contains(e)) or pinned(s)) implies t.kind==s.kind,
      stale.contains(e) implies t==s,
      (s.phase=="offer" and e=="recheck") implies advance(t,"user").phase=="reserved",
      (s.phase=="committing" and e=="lost") implies t.phase=="interrupted",
      (s.phase=="interrupted" and e!="intact" and e!="beforeStop" and e!="verified") implies t.phase=="interrupted",
      (not(pinned(s)) and blockers.contains(e)) implies t.hard,
      (t.phase!="waiting" and t.phase!="interrupted" and t.phase!="superseded") implies (not(t.hard) and t.kind!="none"),
      (s.hard and e!="idle") implies t.hard,
      (t.notice!=s.notice) implies (s.phase=="submitted" and e=="verified" and t.notice==affected(s)),
      (t.phase!="accepted") implies t.notice==0,
      (not(pinned(s)) and s.phase!="interrupted" and s.phase!="committing" and (changed.contains(e) or blockers.contains(e))) implies t.phase=="waiting",
      (t.phase=="offer") implies advance(advance(advance(advance(t,"user"),"commit"),"submit"),"verified").notice==affected(t),
      (t.phase=="committing" or t.phase=="interrupted") implies advance(t,"intact").phase=="waiting",
      (t.phase=="submitted") implies advance(advance(t,"restart"),"verified").phase=="accepted",
    }
  }
  pure def extend(xs:Set[State]):Set[State] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable=1.to(10).fold(Set(initial),(xs,_)=>extend(xs))
  var state:State
  var event:str
  action init = all { state'=initial, event'="init" }
  action take(e:str):bool = all { state'=advance(state,e), event'=e }
  action step = { nondet e=events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>events.forall(e=>legal(s,e))) and
    kinds.filter(k=>k!="none").forall(k=>reachable.exists(s=>s.kind==k and s.notice==1)))
  run recheckReplayTest = init.then(take("unknown")).then(take("fail")).then(take("show")).then(take("recheck"))
    .then(take("user")).then(take("commit")).then(take("submit")).then(take("verified"))
  run stableReplayTest = init.then(take("continuation")).then(take("fail")).then(take("show")).then(take("poll"))
    .then(take("backlog")).then(take("patrol")).then(take("user")).then(take("commit")).then(take("submit")).then(take("verified"))
  run lostCommitReplayTest = init.then(take("unknown")).then(take("fail")).then(take("show")).then(take("user"))
    .then(take("commit")).then(take("lost")).then(take("restart")).then(take("queued")).then(take("intact")).expect(state.hard)
  run interruptedVerificationTest = init.then(take("unknown")).then(take("fail")).then(take("show")).then(take("user"))
    .then(take("commit")).then(take("lost")).then(take("join")).then(take("verified")).expect(state.phase=="superseded" and state.notice==0)
  run negativeTest = init.then(take("wake")).then(take("fail")).then(take("show")).then(take("user"))
    .then(take("commit")).then(take("lost")).then(take("join")).then(take("beforeStop")).then(take("fail")).expect(state.phase=="waiting")
  run approvedReplayTest = init.then(take("unknown")).then(take("fail")).then(take("user")).then(take("show")).then(take("auto"))
    .then(take("partner")).then(take("wrong")).then(take("user")).then(take("commit")).then(take("submit")).then(take("restart"))
    .then(take("oldComplete")).then(take("verified")).then(take("verified")).expect(state.notice==1)
  run staleReplayTest = init.then(take("wake")).then(take("fail")).then(take("show")).then(take("user")).then(take("change"))
    .then(take("submit")).then(take("oldFailure")).then(take("fail")).then(take("show")).then(take("oldUser")).then(take("user"))
    .then(take("oldSubmit")).then(take("commit")).then(take("submit")).then(take("verified")).expect(state.notice==1)
  run cancelledReplayTest = init.then(take("continuation")).then(take("fail")).then(take("show")).then(take("user"))
    .then(take("handoff")).then(take("fail")).then(take("show")).then(take("user")).then(take("oldSubmit"))
    .then(take("busy")).then(take("idle")).then(take("submit")).expect(state.phase=="waiting")
  run hardReplayTest = init.then(take("queued")).then(take("unknown")).then(take("fail")).then(take("show"))
    .then(take("held")).then(take("fail")).then(take("child")).then(take("fail")).then(take("user")).then(take("submit"))
    .expect(state.phase=="waiting")
  run memberReplayTest = init.then(take("unknown")).then(take("fail")).then(take("show")).then(take("join"))
    .then(take("user")).then(take("submit")).expect(state.phase=="waiting")
  run replacedReplayTest = init.then(take("mixed")).then(take("fail")).then(take("show")).then(take("user"))
    .then(take("commit")).then(take("submit")).then(take("join")).then(take("verified")).expect(state.phase=="superseded" and state.notice==0)
  run mixedReplayTest = init.then(take("mixed")).then(take("fail")).then(take("show")).then(take("user"))
    .then(take("commit")).then(take("submit")).then(take("leaveA")).then(take("lost")).then(take("restart"))
    .then(take("verified")).then(take("verified")).expect(state.notice==2)
  run lateQueueReplayTest = init.then(take("mixed")).then(take("fail")).then(take("show")).then(take("user"))
    .then(take("commit")).then(take("queued")).then(take("submit")).then(take("beforeStop")).expect(state.phase=="waiting" and state.hard)
  run intactReplayTest = init.then(take("unknown")).then(take("fail")).then(take("show")).then(take("user"))
    .then(take("commit")).then(take("restart")).then(take("intact")).then(take("oldSubmit")).expect(state.phase=="waiting")
}
