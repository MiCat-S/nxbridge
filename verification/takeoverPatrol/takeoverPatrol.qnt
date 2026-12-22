// 只跟踪原成员的一份退出巡检和一份可选的后台回收预约。探测、写文件和事务都可能延期。
// 资格和显示时间只改变提示应出现在哪里，不能让未证实退出的租约释放或越过真正耗尽的重试额度。
module takeoverPatrol {
  type Patrol = {scope:str,enabled:bool,paused:bool,condition:str,age:int,asserted:bool,attempts:int,reservation:str}
  // 等待从首次核验未决开始。未检查过的启动阶段和健康窗口都没有等待时钟。
  pure val initial = {scope:"current",enabled:true,paused:false,condition:"preparing",age:-1,asserted:false,attempts:0,reservation:"none"}
  pure val scopes = Set("current","detached","rejoined")
  pure val controls = Set("enabled","disabled","paused","resumed")
  // repeatedFailure 表示同一原因至少连续失败三次。单次失败仍只自动重试。
  pure val checks = Set("unknown","incomplete","stopping","healthy","settleFailed","repeatedFailure","settled")
  pure val events = scopes.union(controls).union(checks).union(Set("restart","defer","almost","tick","hour","retire","failure","retired","legacyWait","asserted"))
  pure def held(s:Patrol):bool = s.condition!="settled"
  // 暂停保留在成员状态中。离房后的原预约不需要恢复投递，但提交和结清回收都必须复核启用状态。
  pure def canFinish(s:Patrol):bool =
    s.enabled and s.scope=="detached" and s.reservation=="pending" and s.condition=="settled"
  pure def eligible(s:Patrol):bool = canFinish(s) and s.attempts<3
  // incomplete 代表原组已空且不可能再取得退出证明，其余资格已核实。用户一旦声明即转回自动核对。
  pure def immediate(s:Patrol):bool = not(s.asserted) and s.condition=="incomplete" and s.scope=="current"
  pure def reason(s:Patrol):str =
    if (s.asserted) "asserted" else if (s.age<0) "none" else s.condition
  pure def visible(s:Patrol):str =
    // 离房后只提示需要处理的持续失败。已核实的外窗冲突另行提示，旧库重入者仍需看到原资格的拦截。
    if (not(held(s)) or (not(immediate(s)) and s.age<300000)) "quiet"
    else if (s.scope=="detached" and (s.asserted or s.condition!="repeatedFailure")) "quiet"
    else if (s.scope=="current") "member" else "global"
  // 本模型只签发当前成员的令牌。离房后的拒绝和独立确认归 detachedWindow，不能沿用这里的时钟或令牌。
  pure def assertionWindow(s:Patrol):str =
    if (immediate(s)) "now"
    else if (s.asserted or s.condition!="unknown" or s.scope!="current" or s.age<300000) "none"
    else if (s.age<3600000) "impossibleOnly"
    else "unresolved"
  pure def move(s:Patrol,e:str):Patrol = {
    // 声明不改写当前观察。原预约只在客观结算后才可回收，原成员静默接续由 takeoverResume 独立核验。
    if (e=="asserted" and assertionWindow(s)!="none") s.with("asserted",true)
    else if (scopes.contains(e)) {
      if (s.scope=="rejoined" or (s.scope=="detached" and e!="rejoined")) s
      else s.with("scope",e)
    }
    else if (e=="enabled" or e=="disabled") s.with("enabled",e=="enabled")
    else if (e=="paused" or e=="resumed") s.with("paused",e=="paused")
    // 预约只记下待办，真正的回收要等退出结算。已经结清的原预约不会再次执行。
    else if (e=="retire" and s.scope=="detached" and s.reservation=="none") s.with("reservation","pending")
    // 历史记录若把最后一次等待当作失败，只能归还可证实未提交的这一次，之后不再重计。
    else if (e=="legacyWait" and held(s) and s.scope=="detached" and s.enabled and s.reservation=="none")
      { ...s,attempts:2,reservation:"pending" }
    else if (e=="failure" and eligible(s)) s.with("attempts",s.attempts+1)
    // retired 是原代次已退出的确证。即使耗尽重试也可只读核验，不能再提交一次回收。
    else if (e=="retired" and canFinish(s)) s.with("reservation","done")
    else if (not(held(s))) s
    else if (checks.contains(e) or e=="defer")
      { ...s,condition:if (e=="defer") "settleFailed" else e,asserted:s.asserted and e!="settled",
        age:if ((e=="healthy" and not(s.asserted)) or e=="settled") -1 else if (s.age<0) 0 else s.age }
    else if (e=="almost" and s.age==0) s.with("age",299999)
    else if (e=="tick" and s.age>=0 and s.age<300000) s.with("age",300000)
    else if (e=="hour" and s.age>=0) s.with("age",3600000)
    else s
  }
  // 原预约仅属于离房时的代次。重入、结算、重新启用顺序任意，条件齐备就撤销原预约，不提交停机。
  pure def advance(s:Patrol,e:str):Patrol = {
    val t=move(s,e)
    if (t.scope=="rejoined" and t.enabled and t.condition=="settled" and t.reservation=="pending")
      t.with("reservation","cancelled")
    else t
  }
  pure def legal(s:Patrol,e:str):bool = {
    val t=advance(s,e)
    all {
      (held(s) and e!="settled") implies held(t),
      (e=="asserted") implies t==(if (assertionWindow(s)!="none") s.with("asserted",true) else s),
      (t.asserted and not(s.asserted)) implies e=="asserted",
      (s.asserted and e!="settled") implies t.asserted,
      t.asserted implies (held(t) and not(eligible(t)) and assertionWindow(t)=="none" and reason(t)=="asserted" and
        visible(t)==(if (t.age<300000 or t.scope=="detached") "quiet" else if (t.scope=="current") "member" else "global")),
      (held(s) and checks.contains(e)) implies t.condition==e,
      (held(s) and not(s.asserted) and e=="healthy") implies t.age == -1,
      (not(held(s)) or e=="settled") implies (not(held(t) or t.asserted) and reason(t)=="none" and visible(t)=="quiet"),
      (held(s) and s.age>=0 and e=="tick" and t.scope!="detached") implies visible(t)!="quiet",
      (t.scope=="detached") implies ((visible(t)=="global") ==
        (t.condition=="repeatedFailure" and not(t.asserted) and t.age>=300000)),
      (held(s) and s.age>=0 and not(Set("healthy","settled").contains(e))) implies t.age>=s.age,
      (visible(t)=="member") implies t.scope=="current",
      (visible(t)=="global") implies Set("detached","rejoined").contains(t.scope),
      (not(immediate(s)) and s.age<300000) implies visible(s)=="quiet",
      (not(s.asserted) and Set("preparing","healthy").contains(s.condition) and checks.contains(e) and e!="healthy" and e!="settled") implies t.age==0,
      (t.condition=="preparing") implies (t.age<0 and visible(t)=="quiet"),
      (assertionWindow(t)!="none") implies (visible(t)=="member" and Set("unknown","incomplete").contains(t.condition) and t.scope=="current"),
      (assertionWindow(t)=="now") == (immediate(t) and visible(t)!="quiet"),
      (assertionWindow(t)=="unresolved") implies t.age>=3600000,
      (s.scope=="rejoined") implies (not(eligible(t)) and t.scope=="rejoined"),
      (e!="paused" and e!="resumed") implies t.paused==s.paused,
      (e!="enabled" and e!="disabled") implies t.enabled==s.enabled,
      controls.contains(e) implies (s.scope==t.scope and t.attempts==s.attempts),
      (not(t.enabled)) implies not(eligible(t)),
      (not(s.enabled)) implies t.attempts==s.attempts,
      (e=="restart" or (held(s) and Set("failure","retired").contains(e))) implies t==s,
      (t.attempts!=s.attempts) implies (e=="legacyWait" or (eligible(s) and e=="failure")),
      Set("done","cancelled").contains(s.reservation) implies (t.reservation==s.reservation and t.attempts==s.attempts),
      (s.reservation=="pending" and t.reservation=="done") implies
        (e=="retired" and s.scope=="detached" and s.enabled and not(held(s))),
      (s.reservation=="pending" and t.reservation!="done") implies
        (t.reservation==(if (t.scope=="rejoined" and t.enabled and t.condition=="settled") "cancelled" else "pending")),
      (t.reservation=="cancelled") implies (t.scope=="rejoined" and t.attempts==s.attempts and not(eligible(t))),
      (s.attempts==3) implies (t.attempts==3 and not(eligible(t))),
      (t.scope=="detached" and t.reservation=="pending" and t.attempts<3 and t.condition=="settled") implies
        (eligible(t)==t.enabled),
      (eligible(s) and e=="failure") implies t.attempts==s.attempts+1,
      (canFinish(s) and e=="retired") implies t.reservation=="done",
    }
  }
  pure def extend(xs:Set[Patrol]):Set[Patrol] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(11).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Patrol
  var event:str
  action init = all { state'=initial,event'="init" }
  action take(e:str):bool = all { state'=advance(state,e),event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>events.forall(e=>legal(s,e))) and
    tuples(scopes,Set(false,true),Set(false,true)).forall(((k,b,p))=>
      reachable.exists(s=>s.scope==k and s.enabled==b and s.paused==p and visible(s)!="quiet")))
  run assertionTest = init.expect(tuples(scopes,Set(false,true),Set(false,true)).forall(((k,b,p))=>{
    val matching=reachable.filter(s=>s.scope==k and s.enabled==b and s.paused==p and s.asserted)
    matching.exists(s=>s.condition=="healthy" and s.age>=0) and matching.forall(s=>{
      val healthy=advance(s,"healthy")
      val waiting=advance(advance(healthy,"restart"),"unknown")
      reason(healthy)=="asserted" and waiting.age==s.age and reason(waiting)=="asserted" and
        assertionWindow(advance(waiting,"hour"))=="none" and advance(waiting,"settled")==advance(s,"settled")
    })
  }))
  run incompleteReplayTest = init.then(take("incomplete")).then(take("restart"))
    .expect(visible(state)=="member" and assertionWindow(state)=="now" and state.age==0)
    .then(take("asserted")).expect(held(state) and state.asserted and visible(state)=="quiet")
    .then(take("tick")).expect(visible(state)=="member" and assertionWindow(state)=="none")
  run incompleteDetachedReplayTest = init.then(take("incomplete")).then(take("detached")).then(take("restart"))
    .then(take("asserted")).expect(held(state) and not(state.asserted) and visible(state)=="quiet" and assertionWindow(state)=="none")
    .then(take("almost")).then(take("tick")).then(take("asserted"))
    .expect(visible(state)=="quiet" and not(state.asserted) and assertionWindow(advance(state,"rejoined"))=="none")
  run detachedReplayTest = init.then(take("detached")).then(take("retire")).then(take("failure")).then(take("failure"))
    .then(take("failure")).then(take("almost")).then(take("restart")).then(take("tick")).then(take("defer"))
    .then(take("settled")).expect(eligible(state) and state.attempts==0)
  run disabledReplayTest = init.then(take("disabled")).then(take("almost")).then(take("unknown")).then(take("tick"))
    .then(take("restart")).expect(visible(state)=="member")
  run disabledDepartureReplayTest = init.then(take("disabled")).then(take("detached")).then(take("retire"))
    .then(take("paused")).then(take("settled")).then(take("failure")).then(take("retired")).then(take("restart"))
    .then(take("resumed")).expect(not(held(state) or eligible(state)) and state.attempts==0 and state.reservation=="pending")
  run disabledReturnReplayTest = init.then(take("detached")).then(take("retire")).then(take("settled"))
    .then(take("failure")).then(take("disabled")).then(take("retired")).then(take("failure")).then(take("enabled"))
    .then(take("retired")).expect(state.attempts==1 and state.reservation=="done")
  run rejoinedDisabledReplayTest = init.then(take("detached")).then(take("retire")).then(take("disabled"))
    .then(take("rejoined")).then(take("settled")).then(take("enabled")).then(take("retired")).then(take("failure"))
    .expect(state.reservation=="cancelled" and not(eligible(state)) and state.attempts==0)
  run rejoinedSpentReplayTest = init.then(take("detached")).then(take("retire")).then(take("settled"))
    .then(take("failure")).then(take("disabled")).then(take("rejoined")).then(take("restart")).then(take("enabled"))
    .expect(state.reservation=="cancelled" and state.attempts==1)
  run oldWorkerReplayTest = init.then(take("stopping")).then(take("almost")).then(take("restart")).then(take("defer"))
    .then(take("tick")).then(take("stopping")).then(take("hour")).then(take("asserted"))
    .expect(visible(state)=="member" and held(state) and assertionWindow(state)=="none")
  run assertionReplayTest = init.then(take("unknown")).then(take("hour")).then(take("asserted"))
    .then(take("detached")).then(take("retire")).then(take("restart")).then(take("failure")).then(take("retired"))
    .expect(held(state) and state.asserted and visible(state)=="quiet" and state.reservation=="pending" and state.attempts==0)
    .then(take("settled")).expect(eligible(state) and not(state.asserted) and visible(state)=="quiet")
  run acknowledgedReplayTest = init.then(take("unknown")).then(take("tick")).then(take("asserted"))
    .then(take("restart")).then(take("disabled")).then(take("healthy"))
    .expect(state.age==300000 and reason(state)=="asserted" and visible(state)=="member")
    .then(take("restart")).then(take("unknown"))
    .expect(state.age==300000 and reason(state)=="asserted" and visible(state)=="member")
    .then(take("almost")).then(take("tick"))
    .expect(state.condition=="unknown" and reason(state)=="asserted" and assertionWindow(state)=="none")
  run assertedRejoinedReplayTest = init.then(take("unknown")).then(take("hour")).then(take("asserted"))
    .then(take("detached")).then(take("retire")).then(take("disabled")).then(take("rejoined")).then(take("restart")).then(take("unknown"))
    .expect(state.asserted and state.reservation=="pending" and visible(state)=="global")
    .then(take("settled")).then(take("enabled"))
    .expect(not(state.asserted) and state.reservation=="cancelled" and state.attempts==0)
  run hourReplayTest = init.then(take("unknown")).then(take("tick")).then(take("restart")).then(take("hour"))
    .expect(assertionWindow(state)=="unresolved").then(take("detached")).then(take("asserted")).then(take("restart"))
    .then(take("unknown")).expect(assertionWindow(state)=="none" and not(state.asserted) and visible(state)=="quiet" and held(state))
  run detachedFailureReplayTest = init.then(take("unknown")).then(take("tick")).then(take("detached"))
    .then(take("settleFailed")).expect(visible(state)=="quiet")
    .then(take("repeatedFailure")).then(take("restart")).expect(visible(state)=="global" and held(state))
    .then(take("unknown")).expect(visible(state)=="quiet" and assertionWindow(state)=="none")
  run rejoinReplayTest = init.then(take("paused")).then(take("unknown")).then(take("tick")).then(take("detached"))
    .then(take("retire")).then(take("rejoined")).then(take("settleFailed")).expect(visible(state)=="global" and not(eligible(state)))
  run healthyReplayTest = init.then(take("unknown")).then(take("tick")).then(take("healthy")).then(take("tick"))
    .expect(visible(state)=="quiet" and held(state))
  run oldWaitReplayTest = init.then(take("detached")).then(take("legacyWait")).then(take("restart")).then(take("legacyWait"))
    .then(take("settled")).then(take("failure")).then(take("restart")).expect(not(eligible(state)) and state.attempts==3)
}
