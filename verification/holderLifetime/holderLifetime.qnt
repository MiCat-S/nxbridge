// 一代持有进程，固定原房间、成员、成员资格、会话和持有者代次。verified 表示原路由及本次权限已核验。
// 控制租约和事件序号见 holderStream。evidence 只能结清原资格，不能发业务命令或把权限交给重入者。
module holderLifetime {
  type Slot = { build:str, link:str, scope:str, expired:bool }
  type Work = { proof:bool, turn:bool, tools:bool, permissions:bool, configuring:bool, pending:bool, writing:bool, unacked:bool }
  type Facts = { slot:Slot, work:Work, attempt:str, verified:bool, recovery:bool, exited:bool, saved:bool }
  type Policy = { access:str, attach:str, idle:bool, canStart:bool, canClose:bool, canRetire:bool, canArchive:bool, retire:str, canRecover:bool, attempt:str }
  type Frame = { facts:Facts, policy:Policy }
  pure val empty = {proof:true,turn:false,tools:false,permissions:false,configuring:false,pending:false,writing:false,unacked:false}
  pure val initial = {slot:{build:"same", link:"owner", scope:"live", expired:false},work:empty,attempt:"none",verified:true,recovery:false,exited:false,saved:false}
  pure val direct = Set("legacy","migrating")
  pure val departed = Set("left","removed")
  pure val attached = Set("owner","evidence")
  pure val inactive = Set("lost","closing","dead")
  pure val changes = Set("disconnect","attach","newBuild","incompatible","disable","enable","leave","archive","uninstall",
    "expire","replace","reap","lost","rediscover","probeDead","busy","rejoin")
  pure val events = changes.union(Set("start","end","commit","ack","tool","toolDone","approval","approvalDone",
    "configure","configured","write","written","request","response","receipt","unverified","nativeProof","ready",
    "wrongScope","wrongOwner","verify","recover","wrongSession","exit","retire","close","archiveResults","diskError"))

  // 外部请求、在途写入和用户审批可以并存。即便 prompt 已结束，后来的后台工具仍占用原进程。
  pure def quiet(w:Work):bool = w.proof and not(w.turn or w.tools or w.permissions or w.configuring or w.pending or w.writing or w.unacked)
  pure def permission(s:Slot):str = if (s.scope=="live" and s.build!="incompatible") "control" else "evidence"
  pure def access(s:Slot,verified:bool):str =
    if (not(verified) or not(attached.contains(s.link))) "none" else if (s.link=="evidence") "evidence" else permission(s)
  pure def attach(s:Slot,verified:bool):str =
    if (verified and s.link=="away" and not(direct.contains(s.build))) permission(s) else "none"
  pure def retirement(s:Slot,idle:bool):str =
    if (not(idle)) "none"
    else if (departed.contains(s.scope) or (s.link=="away" and s.expired) or s.build=="incompatible") "reap"
    else if (s.scope=="live" and s.link=="owner" and Set("stale","migrating").contains(s.build)) "replace"
    else "none"
  pure def policy(f:Facts):Policy = {
    val s = f.slot
    val live = f.verified and not(inactive.contains(s.link))
    val nativeIdle = live and (f.exited or quiet(f.work.with("unacked",false)))
    val idle = nativeIdle and not(f.work.unacked) and f.attempt!="pending"
    val current = access(s,f.verified)
    { access:current, attach:attach(s,f.verified), idle:idle, retire:retirement(s,idle),
      canClose:current=="control" and f.exited and not(f.work.unacked),
      canRetire:idle and current!="none",
      canArchive:nativeIdle and s.link=="away" and s.scope=="removed" and f.work.unacked,
      canStart:idle and not(f.exited) and current=="control" and Set("legacy","same").contains(s.build),
      // 只验收新代已核实恢复的原会话，不用它证明旧请求的结果。
      canRecover:f.verified and s.link=="dead" and s.scope=="live" and f.recovery,
      attempt:if (f.verified and s.link=="dead" and f.attempt=="pending") "unknown" else f.attempt }
  }

  pure def link(s:Slot,target:str):Slot = s.with("link",target).with("expired",false)
  pure def change(s:Slot,e:str,verified:bool,idle:bool):Slot = {
    if (e=="uninstall") s.with("scope","removed")
    else if (Set("leave","archive").contains(e) and not(departed.contains(s.scope))) s.with("scope","left")
    else if (e=="disable" and s.scope=="live") s.with("scope","off")
    else if (e=="enable" and s.scope=="off") s.with("scope","live")
    else if (not(verified)) s
    else if (e=="probeDead" and Set("lost","closing").contains(s.link)) link(s,"dead")
    // 重新找到的是已核验、没有控制连接的原进程，仍须申请一份新租约。
    else if (e=="rediscover" and s.link=="lost" and not(direct.contains(s.build))) link(s,"away")
    else if (inactive.contains(s.link)) s
    else if (e=="newBuild" and s.build=="legacy") s.with("build","migrating")
    else if (e=="newBuild" and s.build=="same") s.with("build","stale")
    else if (e=="incompatible" and s.link=="away") s.with("build","incompatible")
    else if (e=="disconnect" and attached.contains(s.link)) link(s,if (direct.contains(s.build)) "lost" else "away")
    else if (e=="attach" and attach(s,verified)!="none") link(s,if (attach(s,verified)=="control") "owner" else "evidence")
    else if (e=="lost") link(s,"lost")
    else if (e=="busy") s.with("expired",false)
    else if (e=="expire" and s.link=="away" and idle) s.with("expired",true)
    // 发起关闭不证明退出；在持有进程接受关闭的同一步复查空闲并撤销控制权。
    else if (Set("reap","replace").contains(e) and retirement(s,idle)==e) link(s,"closing")
    else s
  }

  // 工作变化来自持有进程自身的观察。Done / response 表示最后一份在途活动结清。
  pure def activity(w:Work,e:str):Work = {
    if (e=="tool") w.with("tools",true)
    else if (e=="toolDone") w.with("tools",false)
    else if (e=="approval") w.with("permissions",true)
    else if (e=="approvalDone") w.with("permissions",false)
    else if (e=="configure") w.with("configuring",true)
    else if (e=="configured") w.with("configuring",false)
    else if (e=="write") w.with("writing",true)
    else if (e=="written") w.with("writing",false)
    else if (e=="request") w.with("pending",true)
    else if (e=="response") w.with("pending",false)
    else if (e=="receipt") w.with("unacked",true)
    else if (e=="unverified") w.with("proof",false)
    else if (e=="nativeProof") w.with("proof",true)
    else w
  }
  pure def advance(f:Facts,e:str):Facts = {
    val p = policy(f)
    val s = change(f.slot,e,f.verified,p.idle)
    val w = f.work
    val moved = f.with("slot",s).with("attempt",p.attempt).with("recovery",e=="recover")
    if (e=="wrongScope" or e=="wrongOwner") moved.with("verified",false)
    else if (e=="verify") moved.with("verified",true)
    else if (Set("closing","dead").contains(s.link)) moved
    // close 是控制方主动终止，不是条件退役。原生断流后先等最后一份回执。
    else if ((e=="close" and p.canClose) or (e=="retire" and p.canRetire)) moved.with("slot",link(s,"closing"))
    else if (e=="archiveResults" and p.canArchive) moved.with("slot",link(s,"closing")).with("saved",true)
    else if ((e=="exit" or (e=="close" and p.access=="control")) and not(f.exited)) moved.with("exited",true).with("work",w.with("turn",false).with("unacked",true))
    else if (f.exited and e!="commit" and e!="ack") moved
    else if (e=="start" and p.canStart) moved.with("work",w.with("turn",true).with("proof",false)).with("attempt","pending")
    else if (e=="end" and w.turn) moved.with("work",w.with("turn",false).with("proof",true).with("unacked",true))
    else if (e=="commit" and p.access!="none" and not(w.turn) and f.attempt=="pending" and w.unacked)
      moved.with("attempt","committed")
    // 轮中审批等中间事件按 holderStream 的 replay→ack 前进。只有最后的终态须等原提示结算。
    else if (e=="ack" and p.access!="none" and (w.turn or f.attempt!="pending")) moved.with("work",w.with("unacked",false))
    else {
      val observed = activity(w,e)
      moved.with("work",observed).with("slot",if (quiet(observed)) s else s.with("expired",false))
    }
  }

  // 分别穷举并行活动和控制权。关闭决策只读当步的空闲位，因此同时覆盖每个位置的空闲和忙碌两种输入。
  pure val bit = Set(false,true)
  pure val activities = tuples(bit,bit,bit,bit,bit,bit,bit,bit).map(((i,t,b,a,c,p,w,u)) =>
    {proof:i,turn:t,tools:b,permissions:a,configuring:c,pending:p,writing:w,unacked:u})
  pure def valid(s:Slot):bool = all {
    s.expired implies s.link=="away",
    direct.contains(s.build) implies not(Set("away","evidence").contains(s.link)),
    s.build=="incompatible" implies s.link!="owner",
  }
  pure val slots = tuples(Set("legacy","migrating","same","stale","incompatible"),
    Set("owner","evidence","away","lost","closing","dead"),Set("live","off","left","removed"),bit)
    .map(((b,l,c,x))=>{build:b,link:l,scope:c,expired:x}).filter(valid)
  pure def legal(s:Slot,e:str,v:bool,q:bool):bool = {
    val f = initial.with("slot",s).with("verified",v).with("work",empty.with("tools",not(q)))
    val p = policy(f)
    val t = change(s,e,v,p.idle)
    all {
      valid(t),
      (not(v)) implies (p.access=="none" and p.attach=="none" and p.retire=="none" and not(p.canStart)),
      (not(v) and Set("attach","disconnect","reap","replace","lost","rediscover","probeDead").contains(e)) implies t==s,
      (p.attach!="none") implies (v and s.link=="away" and not(direct.contains(s.build)) and p.access=="none"),
      (p.access!="none") implies (v and attached.contains(s.link) and p.attach=="none"),
      (p.access=="evidence" and e=="enable") implies (s.link!="evidence" or access(t,v)=="evidence"),
      (s.link=="evidence" or s.scope!="live" or s.build=="incompatible") implies
        (p.access!="control" and p.attach!="control" and not(p.canStart)),
      (p.canStart) implies (v and q and s.link=="owner" and s.scope=="live" and Set("legacy","same").contains(s.build)),
      (s.link!="closing" and t.link=="closing") implies (q and v and not(inactive.contains(s.link)) and e==p.retire),
      (inactive.contains(s.link)) implies (not(p.idle) and p.access=="none" and p.attach=="none" and p.retire=="none"),
      (s.link=="lost" and t.link!="lost") implies (v and Set("probeDead","rediscover").contains(e)),
      (s.link=="closing") implies Set("dead","closing").contains(t.link),
      (s.link!="dead" and t.link=="dead") implies (v and e=="probeDead" and Set("lost","closing").contains(s.link)),
      (s.link=="dead") implies t.link=="dead",
      departed.contains(s.scope) implies departed.contains(t.scope),
      (s.link=="away" and v and (departed.contains(s.scope) or s.build=="incompatible")) implies
        (p.attach=="evidence" and (e=="attach" implies t.link=="evidence")),
      (p.idle and (departed.contains(s.scope) or s.build=="incompatible")) implies p.retire=="reap",
      (s.expired and e=="busy" and v) implies not(t.expired),
      (s.link=="away" and p.idle and e=="expire") implies (t.expired and retirement(t,true)=="reap"),
    }
  }
  pure def blockers(w:Work):bool = {
    val f = initial.with("work",w)
    val stale = f.with("slot",initial.slot.with("build","stale"))
    val expired = f.with("slot",initial.slot.with("link","away").with("expired",true))
    all {
      policy(f).canStart==(w==empty),
      (advance(stale,"replace").slot.link=="closing")==(w==empty),
      (advance(expired,"reap").slot.link=="closing")==(w==empty),
      (w!=empty) implies not(advance(expired,"expire").slot.expired),
    }
  }
  // 即使断连后才结束，原资格仍有一条能在不恢复业务控制权的情况下结算并回收的路径。
  pure def drain(s:Slot):bool = {
    val active = initial.with("slot",s).with("work",empty.with("turn",true).with("proof",false)).with("attempt","pending")
    val closed = advance(active,"end")
    val reader = advance(closed,"attach")
    val committed = advance(reader,"commit")
    val settled = advance(committed,"ack")
    val dead = advance(advance(committed,"lost"),"probeDead")
    all {
      closed.work.unacked and policy(closed).retire=="none",
      policy(reader).access=="evidence" and not(policy(reader).canStart),
      advance(reader,"ack")==reader,
      advance(reader.with("verified",false),"commit").attempt=="pending",
      committed.attempt=="committed" and policy(committed).retire=="none",
      advance(committed.with("verified",false),"ack").work.unacked,
      not(settled.work.unacked) and advance(settled,"reap").slot.link=="closing",
      policy(dead).attempt=="committed" and policy(advance(advance(reader,"lost"),"probeDead")).attempt=="unknown",
    }
  }
  // 退役和强制关闭有各自的权限。最后一条原生事件只在确认或停用安装并保存证据后释放。
  pure def termination(w:Work,exited:bool):bool = {
    val f = initial.with("work",w).with("exited",exited)
    val read = advance(advance(f,"disconnect"),"leave")
    val evidence = advance(read,"attach")
    val off = advance(f,"disconnect").with("slot",read.slot.with("scope","off"))
    val removed = advance(read,"uninstall")
    val saved = advance(removed,"archiveResults")
    val canStop = exited or quiet(w.with("unacked",false))
    all {
      policy(f).canClose==(exited and not(w.unacked)),
      not(policy(evidence).canClose) and not(policy(read).canClose),
      policy(f).canRetire==(canStop and not(w.unacked)),
      policy(evidence).canRetire==policy(f).canRetire,
      exited implies not(policy(f).canStart),
      not(policy(off).canArchive) and not(policy(evidence).canArchive),
      not(advance(removed,"diskError").saved),
      (saved.slot.link=="closing")==saved.saved and saved.saved==(canStop and w.unacked),
      not(policy(f.with("verified",false)).canClose) and not(policy(removed.with("verified",false)).canArchive),
    }
  }
  pure def frame(f:Facts):Frame = {facts:f,policy:policy(f)}
  var state:Frame
  var event:str
  action init = all {state'=frame(initial),event'="init"}
  action legacy = all {state'=frame(initial.with("slot",initial.slot.with("build","legacy"))),event'="legacy"}
  action take(e:str):bool = all {state'=frame(advance(state.facts,e)),event'=e}
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(
    slots.forall(s=>changes.forall(e=>bit.forall(v=>bit.forall(q=>legal(s,e,v,q))))) and
    activities.forall(w=>blockers(w) and bit.forall(x=>termination(w,x))) and
    slots.filter(s=>s.link=="away" and (departed.contains(s.scope) or s.build=="incompatible")).forall(s=>drain(s)) and
    slots.forall(s=>Set("none","pending","committed","unknown").forall(a=>{
      val f = initial.with("slot",s).with("attempt",a).with("recovery",true)
      val p = policy(f)
      all {
        p.canRecover==(s.scope=="live" and s.link=="dead"),
        not(policy(f.with("recovery",false)).canRecover),
        not(policy(f.with("verified",false)).canRecover) and policy(f.with("verified",false)).attempt==a,
        a=="pending" implies (not(p.idle) and p.retire=="none"),
        (a=="pending" and s.link=="dead") implies p.attempt=="unknown",
        a!="pending" implies p.attempt==a,
      }
    })))
  run exitRetireReplayTest = init.then(take("start")).then(take("tool")).then(take("exit")).then(take("close"))
    .then(take("disconnect")).then(take("leave")).then(take("attach")).then(take("retire"))
    .then(take("commit")).then(take("ack")).then(take("close")).then(take("retire")).expect(state.facts.slot.link=="closing")
  run lostActivityReplayTest = init.then(take("lost")).then(take("tool")).then(take("rediscover"))
    .then(take("expire")).then(take("reap")).expect(state.facts.slot.link=="away" and not(state.policy.idle))
  run lostExitReplayTest = init.then(take("start")).then(take("approval")).then(take("receipt")).then(take("ack"))
    .then(take("approvalDone")).then(take("lost")).then(take("exit")).then(take("rediscover")).then(take("attach"))
    .then(take("commit")).then(take("ack")).then(take("retire")).expect(state.facts.slot.link=="closing")
  run interruptReplayTest = init.then(take("start")).then(take("retire")).then(take("close")).then(take("lost")).then(take("probeDead"))
    .expect(state.policy.attempt=="unknown")
  run orphanReplayTest = init.then(take("start")).then(take("disconnect")).then(take("disable")).then(take("end"))
    .then(take("archiveResults")).then(take("uninstall")).then(take("diskError")).then(take("archiveResults"))
    .expect(state.facts.saved and state.facts.slot.link=="closing")
  run legacyReplayTest = legacy.then(take("start")).then(take("newBuild")).then(take("replace")).then(take("end"))
    .then(take("commit")).then(take("replace")).then(take("ack")).then(take("start")).then(take("replace"))
    .then(take("recover")).then(take("probeDead")).then(take("wrongSession")).then(take("recover"))
  run concurrentReplayTest = init.then(take("start")).then(take("tool")).then(take("approval")).then(take("configure"))
    .then(take("request")).then(take("write")).then(take("newBuild")).then(take("end")).then(take("commit"))
    .then(take("ack")).then(take("replace")).then(take("toolDone")).then(take("approvalDone")).then(take("configured"))
    .then(take("response")).then(take("replace")).then(take("written")).then(take("tool")).then(take("replace"))
    .then(take("toolDone")).then(take("replace"))
  run departedReplayTest = init.then(take("start")).then(take("disconnect")).then(take("leave")).then(take("end"))
    .then(take("wrongScope")).then(take("attach")).then(take("verify")).then(take("attach")).then(take("start"))
    .then(take("commit")).then(take("wrongOwner")).then(take("ack")).then(take("verify")).then(take("ack"))
    .then(take("rejoin")).then(take("reap")).then(take("probeDead")).then(take("recover"))
  run incompatibleReplayTest = init.then(take("start")).then(take("disconnect")).then(take("incompatible")).then(take("end"))
    .then(take("attach")).then(take("commit")).then(take("ack")).then(take("reap")).then(take("probeDead")).then(take("recover"))
  run lostAckReplayTest = init.then(take("start")).then(take("end")).then(take("commit")).then(take("lost"))
    .then(take("probeDead")).then(take("recover")).then(take("uninstall")).then(take("recover"))
  run unknownReplayTest = init.then(take("start")).then(take("lost")).then(take("attach")).then(take("recover"))
    .then(take("wrongScope")).then(take("probeDead")).then(take("verify")).then(take("probeDead")).then(take("recover"))
  run expirationReplayTest = init.then(take("disconnect")).then(take("expire")).then(take("tool")).then(take("toolDone"))
    .then(take("reap")).then(take("unverified")).then(take("ready")).then(take("expire")).then(take("nativeProof"))
    .then(take("receipt")).then(take("expire")).then(take("disable")).then(take("attach")).then(take("enable"))
    .then(take("ack")).then(take("disconnect")).then(take("expire")).then(take("reap"))
}
