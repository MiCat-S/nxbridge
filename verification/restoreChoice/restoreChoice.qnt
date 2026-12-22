module restoreChoice {
  // 同一项目的一个 Claude 或 Codex 席位，默认新建用 A，归档成员原来用 B。
  // 只到名册提交为止。原生表单的版本和租约由 formationLease 核验，宿主启动不在这里模拟。
  // home 是原目录字面路径，key 是核实的物理目录，explicit 为实际启动时是否设置目录变量。
  // 旧记录可能没有 savedKey 或 recordedMode。表单仍绑定本次核实的物理目录与实际登录方式。
  type Source = { membership:int, sid:str, home:str, key:str, explicit:bool }
  type Facts = { policy:str, eligible:bool, source:Source, found:bool, historySid:str,
    savedKey:str, recordedMode:str, launchHome:str, pinKey:str, entry:bool }
  type Slot = { mode:str, restore:bool, create:bool, strict:bool, bound:Source }
  type Plan = { facts:Facts, slot:Slot, mustChoose:bool, native:bool, result:str, joined:bool }
  type View = { mode:str, restore:bool, create:bool, result:str, joined:bool }

  pure val original = { membership:1, sid:"S", home:"B", key:"B", explicit:true }
  pure val archive = { policy:"missingRecordedHome", eligible:true, source:original, found:true, historySid:"S",
    savedKey:"", recordedMode:"unknown", launchHome:"B", pinKey:"", entry:true }
  pure val start = { facts:archive, slot:{ mode:"", restore:false, create:false, strict:false, bound:original },
    mustChoose:false, native:false, result:"", joined:false }

  // 普通恢复沿用 ownedPartnerRestoreState 的判断。found 可以仅由文件名证实，不能因内容未核实而自动新建。
  pure def owned(f:Facts):bool = f.eligible and f.source.sid != "" and f.source.home != "" and f.found
  // 只有原表单采用缺失默认目录的例外时才追加这些检查。entry 表示原登录启动入口和配置静态检查通过。
  pure def verified(f:Facts):bool = and {
    f.policy == "ready" or f.policy == "missingRecordedHome",
    owned(f), f.source.sid == f.historySid, f.source.home == f.launchHome, f.entry,
    f.source.key != "", f.pinKey == "" or f.pinKey == f.source.key,
    f.savedKey == "" or f.savedKey == f.source.key,
    f.recordedMode == "unknown" or f.recordedMode == (if (f.source.explicit) "explicit" else "implicit")
  }
  pure def offer(f:Facts,live:bool,automatic:bool):Slot = {
    val create = f.policy == "ready"
    val strict = f.policy == "missingRecordedHome" and verified(f)
    val existing = strict or (create and owned(f))
    val mode = if (live or existing) "choose" else if (not(create)) "unavailable"
      else if (automatic) "auto_create" else "choose"
    { mode:mode, restore:existing, create:create, strict:strict, bound:f.source }
  }

  // 例外资格来自已展示的候选。A 恢复后仍核对 B，普通表单也不能在 A 失效后获得例外资格。
  // 普通流程重新观察历史，持锁时只复核策略与本地成员代次。例外流程持锁时还核验原凭据仍有效。
  pure def current(slot:Slot,f:Facts,locked:bool):bool =
    if (slot.strict) verified(f) and slot.bound == f.source
    else f.policy == "ready" and (if (locked) f.eligible else owned(f))
      and slot.bound.membership == f.source.membership and slot.bound.sid == f.source.sid
  pure def commit(p:Plan,human:bool,observed:Facts,writing:Facts):Plan = {
    if (not(human and p.native and p.slot.mode == "choose" and p.slot.restore))
      { ...p, result:"formation_choice_required" }
    else if (not(current(p.slot,observed,false) and current(p.slot,writing,true)))
      { ...p, result:"formation_changed" }
    else { ...p, result:"restore", joined:true }
  }

  pure val blocked = Set("missingProfile","pinHome","invalidConfig")
  pure val absent = Set("ineligible","noHome","noSid","historyGone")
  pure val unverified = Set("unresolved","staleKey","wrongSid","unknownSid","wrongMode","wrongLiteral","badProgram")
  pure val replacements = Set("moveHome","retarget","alias","switchMode","switchSid","rejoin")
  pure def change(f:Facts,e:str):Facts = {
    val s = f.source
    if (blocked.contains(e)) { ...f, policy:e }
    else if (e == "repairDefault") { ...f, policy:"ready" }
    else if (e == "pinOther") { ...f, policy:"ready", pinKey:"C" }
    else if (e == "pinOriginal") { ...f, policy:"ready", pinKey:"B" }
    else if (e == "ineligible") { ...f, eligible:false }
    else if (e == "noHome") { ...f, source:{ ...s, home:"" } }
    else if (e == "unresolved") { ...f, source:{ ...s, key:"" } }
    else if (e == "staleKey") { ...f, savedKey:"C" }
    else if (e == "noSid") { ...f, source:{ ...s, sid:"" }, historySid:"" }
    else if (e == "historyGone") { ...f, found:false, historySid:"" }
    else if (e == "wrongSid") { ...f, historySid:"T" }
    else if (e == "unknownSid") { ...f, historySid:"" }
    else if (e == "wrongMode") { ...f, recordedMode:if (s.explicit) "implicit" else "explicit" }
    else if (e == "wrongLiteral") { ...f, launchHome:"C" }
    else if (e == "badProgram") { ...f, entry:false }
    else if (e == "moveHome") { ...f, source:{ ...s, home:"C", key:"C" }, launchHome:"C" }
    else if (e == "retarget") { ...f, source:{ ...s, key:"C" } }
    else if (e == "alias") { ...f, source:{ ...s, home:"C" }, launchHome:"C" }
    else if (e == "switchMode") { ...f, source:{ ...s, explicit:not(s.explicit) } }
    else if (e == "switchSid") { ...f, source:{ ...s, sid:"T" }, historySid:"T" }
    else if (e == "rejoin") { ...f, source:{ ...s, membership:2 } }
    else f
  }
  pure def advance(p:Plan,e:str):Plan =
    if (p.joined) p
    else if (e == "choose" or e == "refresh") {
      val slot = offer(p.facts,false,not(p.mustChoose))
      { ...p, slot:slot, mustChoose:p.mustChoose or slot.mode == "choose",
        native:e == "choose" and slot.mode == "choose", result:"" }
    }
    else if (e == "auto" or e == "commit") commit(p,e == "commit",p.facts,p.facts)
    else if (e == "moveAtLock") {
      val moved = change(p.facts,"moveHome")
      commit({ ...p, facts:moved },true,p.facts,moved)
    }
    else { ...p, facts:change(p.facts,e), result:"" }

  var plan:Plan
  var event:str
  var state:View
  action record(p:Plan,e:str):bool = all {
    plan' = p, event' = e, state' = { mode:p.slot.mode, restore:p.slot.restore,
      create:p.slot.create, result:p.result, joined:p.joined }
  }
  action init = record(start,"init")
  action take(e:str):bool = record(advance(plan,e),e)

  // 穷举新建原因、原档缺陷、活窗口与自动新建策略。旧记录无原目录时仍能按正常策略新建。
  pure val flags = Set(false,true)
  pure val policies = blocked.union(Set("ready","missingRecordedHome"))
  pure val faults = absent.union(unverified)
  run candidatesTest = init.expect(tuples(policies,faults.union(Set("valid")),flags,flags).forall(((policy,e,live,auto))=>{
    val slot = offer(change({ ...archive, policy:policy },e),live,auto)
    and {
      slot.create == (policy == "ready"),
      slot.strict == (policy == "missingRecordedHome" and e == "valid"),
      slot.restore == (slot.strict or (policy == "ready" and not(absent.contains(e)))),
      (live or slot.restore) implies slot.mode == "choose",
      (not(live or slot.restore)) implies slot.mode == (if (policy != "ready") "unavailable" else if (auto) "auto_create" else "choose")
    }
  }))

  // 已知登录方式不得改变。未记录时两种方式都可能有效，取得表单后也必须保留本次核实的方式。
  run evidenceTest = init.expect(tuples(flags,Set("","B"),Set("unknown","explicit","implicit")).forall(((explicit,key,mode))=>{
    val source = { ...original, explicit:explicit }
    val f = { ...archive, source:source, recordedMode:mode, savedKey:key }
    val shown = advance({ ...start, facts:f },"choose")
    val hidden = offer(change(f,"historyGone"),true,false)
    val allowed = mode == "unknown" or explicit == (mode == "explicit")
    and {
      shown.slot.restore == allowed,
      commit(shown,true,f,f).joined == allowed,
      not(commit(shown,true,f,change(f,"switchMode")).joined),
      not(commit({ ...shown, slot:hidden },true,f,f).joined)
    }
  }))

  pure val chosen = advance(start,"choose")
  pure val ready = change(archive,"repairDefault")
  pure val ordinary = advance({ ...start, facts:ready },"choose")
  // 同一份旧记录在两种表单中按各自规则重新观察，默认策略变化不能把一类凭据变成另一类。
  run policyTest = init.expect(and {
    not(commit(ordinary,true,archive,ready).joined), not(commit(ordinary,true,ready,archive).joined),
    unverified.forall(e=>{
      val f = change(ready,e)
      val shown = advance({ ...start, facts:f },"choose")
      and {
        shown.slot.mode == "choose", shown.slot.restore, commit(shown,true,f,f).joined,
        not(commit(chosen,true,f,ready).joined), not(commit(chosen,true,ready,f).joined)
      }
    })
  })

  // 表单、重新观察、名册写入是三个不同时间点。穷举后两次读取，包含中途切换又切回 B。
  pure val compatible = Set("same","repairDefault","pinOriginal")
  pure val mutations = blocked.union(faults).union(replacements).union(compatible).union(Set("pinOther"))
  run bindingTest = init.expect(tuples(mutations,mutations).forall(((r,w))=>{
    val read = change(archive,r)
    val write = change(archive,w)
    val done = commit(chosen,true,read,write)
    and {
      replacements.contains(r) implies offer(read,false,true).restore,
      done.joined == (compatible.contains(r) and compatible.contains(w)),
      not(commit(chosen,false,read,write).joined),
      not(commit({ ...chosen, native:false },true,read,write).joined)
    }
  }))

  run explicitReplayTest = init.then(take("choose")).then(take("auto"))
    .expect(state.result == "formation_choice_required" and not(state.joined or state.create))
    .then(take("commit")).expect(state.joined and state.result == "restore")
  run lostReplayTest = init.then(take("choose")).then(take("historyGone")).then(take("commit"))
    .expect(state.result == "formation_changed" and not(state.joined))
    .then(take("refresh")).expect(state.mode == "unavailable")
  run loginReplayTest = init.then(take("choose")).then(take("moveHome")).then(take("commit"))
    .expect(state.result == "formation_changed" and not(state.joined))
  run lockedReplayTest = init.then(take("choose")).then(take("moveAtLock"))
    .expect(state.result == "formation_changed" and not(state.joined))
  run repairedReplayTest = init.then(take("choose")).then(take("repairDefault")).then(take("commit"))
    .expect(state.joined and state.result == "restore")
  run conflictReplayTest = init.then(take("choose")).then(take("repairDefault")).then(take("pinOther")).then(take("commit"))
    .expect(state.result == "formation_changed" and not(state.joined))
  run refreshChoiceReplayTest = init.then(take("choose")).then(take("historyGone")).then(take("refresh"))
    .expect(state.mode == "unavailable").then(take("repairDefault")).then(take("refresh"))
    .expect(state.mode == "choose" and state.create and not(state.restore or state.joined))
  run pinnedReplayTest = init.then(take("choose")).then(take("pinHome")).then(take("commit"))
    .expect(state.result == "formation_changed" and not(state.joined))
    .then(take("refresh")).expect(state.mode == "unavailable")
  run programReplayTest = init.then(take("choose")).then(take("badProgram")).then(take("commit"))
    .expect(state.result == "formation_changed" and not(state.joined))
    .then(take("refresh")).expect(state.mode == "unavailable")
}
