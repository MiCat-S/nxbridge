// M5c / G9、G13、G23。partnerProfile 提供已核实的结果。这里验证磁盘迁移和不同查看者的
// 状态投影。全局配置告警独立保留，不能把其它房间的原始成员编号放进 capabilities。
// 选择和实际档位按宿主原值保存；短期提示消退不等于核验通过，不影响重启完整性检查。
module profileStatus {
  pure val quiet = 300000
  pure val hosts = Set("codex","claudeChild","claudeNative","agy")
  pure val surfaces = Set("roomCopy","cli","mcp","doctor","mod","oldMod","legacy")
  pure val compact = Set("mod","oldMod")
  pure val barStates = Set("barReady","barMissing","barBlocked")
  pure val viewers = Set("self","peer","foreign","unpaired","global","former")
  pure val tiers = Map("fast" -> "fast","priority" -> "fast","standard" -> "standard","default" -> "standard","flex" -> "flex")
  pure def canonical(tier: str): str =
    if (tiers.keys().contains(tier)) tiers.get(tier) else tier
  type Tier = { wanted: str, saved: str, since: int, done: bool }
  pure val empty = { wanted: "", saved: "", since: -1, done: false }
  pure def mismatch(t: Tier): bool =
    if (t.saved != "" and not(tiers.keys().contains(t.saved))) true
    else t.wanted != "" and canonical(t.wanted) != canonical(t.saved)
  pure def tierResult(t: Tier,saved: str,now: int): Tier = {
    val changed = { ...t, saved: saved }
    // 一次没收到档位不能抹掉上次真实报告，也不能重新开启已经完成的期待。
    if (saved == "") t
    else if (not(mismatch(changed))) { ...changed, since: -1, done: true }
    else if (t.since >= 0) changed
    else { ...changed, since: now, done: false }
  }
  type Fact = {
    host: str, group: int, member: int, owner: bool, joined: bool, state: str, warning: bool,
    requested: int, unknownAt: int, updated: int, failed: int, tier: Tier
  }
  pure def initialFact(host: str): Fact = {
    host: host, group: 1, member: 1, owner: true, joined: true, state: "applied", warning: false,
    requested: 0, unknownAt: -1, updated: 0, failed: -1, tier: empty
  }
  pure val foreign = { ...initialFact("codex"), group: 2, warning: true }
  type Read = { id: int, epoch: int, revision: int }
  pure val idle = { id: 0, epoch: 0, revision: 0 }
  type Status = {
    now: int, fact: Fact, other: Fact, viewer: str, relation: str, surface: str, generation: int,
    foreground: bool, frozen: bool, epoch: int, poll: Read, previous: Read, revision: int,
    viewerGeneration: int, observer: int, bar: str, partner: bool
  }
  pure def initial(host: str): Status = {
    now: 1000, fact: initialFact(host), other: foreign, viewer: "peer", relation: "room", surface: "roomCopy",
    generation: 1, foreground: false, frozen: false, epoch: 1, poll: idle, previous: idle, revision: 1,
    viewerGeneration: 1, observer: 1, bar: "barReady", partner: false
  }
  pure val codex = initial("codex")
  pure val agy = initial("agy")
  pure def visibleTo(s: Status,f: Fact): bool =
    f.owner and f.joined and f.group == 1 and s.generation == f.member and s.viewerGeneration == s.observer and
      Set("pair","room").contains(s.relation) and Set("self","peer").contains(s.viewer)
  pure def onset(f: Fact,now: int): int =
    if (f.state != "unknown") -1
    else if (f.unknownAt >= f.requested and f.unknownAt <= now) f.unknownAt
    else if (f.updated >= f.requested and f.updated <= now) f.updated else f.requested
  pure def unknown(f: Fact,now: int): Fact =
    if (f.host != "agy" or f.state == "unknown") f
    else { ...f, state: "unknown", updated: now, unknownAt: now, warning: false, failed: -1 }
  pure def migrate(f: Fact,now: int): Fact =
    if (not(f.owner and f.joined)) { ...f, state: "", warning: false, tier: empty, unknownAt: -1 }
    else if (f.state == "unknown") { ...f, unknownAt: onset(f,now), warning: false }
    else if (f.state == "legacyVerified") { ...f, state: "applied", warning: false }
    else f
  pure def tierVisible(s: Status): bool = {
    val f = s.fact
    val t = f.tier
    f.host == "codex" and f.state == "applied" and visibleTo(s,f) and mismatch(t) and
      not(t.done) and t.since >= 0 and t.since <= s.now and s.now-t.since < quiet
  }
  pure def row(s: Status): str = {
    val f = s.fact
    if (not(visibleTo(s,f))) ""
    else if (f.host == "agy" and f.state == "unknown" and not(s.foreground) and
      s.now-onset(f,s.now) >= quiet) "AGY_PROFILE_UNKNOWN"
    else if (f.state == "pending" and s.now-f.requested >= quiet) "profile_pending"
    else if (f.state == "failed" and f.failed >= 0 and s.now-f.failed < quiet) "profile_failed"
    else if (f.state == "applied" and f.warning) "profile_warning"
    else ""
  }
  pure def warning(s: Status,f: Fact): bool = visibleTo(s,f) and f.warning and f.state == "applied"
  // 保留完整问题列表及兼容字段。超过展示期限后兼容正文也必须撤掉，诊断保留在 get。
  // 单行投影与 M4c 一致，档位提示优先于普通配置告警。用户交互优先于这两种提示。
  type Wire = { profile: str, tier: bool, barInfo: str, tierMessage: bool, inlineWarning: bool,
    partner: bool, saved: str, reported: str }
  pure def packet(s: Status): Wire = {
    val p = row(s)
    val tier = tierVisible(s)
    val chosen = if (tier) "tier_notice" else p
    // saved 原生值和 tier_notice.saved 不同。已知差异只发 reported，未映射值才发 saved。
    val value = s.fact.tier.saved
    val mapped = tiers.keys().contains(value)
    { profile: p, tier: tier, barInfo: if (s.bar == "barReady") chosen else "",
      partner: s.partner and s.viewer == "peer" and visibleTo(s,s.fact),
      saved: if (tier and not(mapped)) value else "", reported: if (tier and mapped) canonical(value) else "",
      tierMessage: tier, inlineWarning: warning(s,s.fact) }
  }
  // dafae31b 的 register.js 仍可在 bar.info 为空时读取 partner.partner_profile。
  // 升房后原成员仍可收到兼容 partner。凡未附 saved 的档位说明均可兜底。
  pure def modLine(s: Status,w: Wire): str =
    if (s.bar == "barBlocked") ""
    else if (w.barInfo != "") w.barInfo
    else if (s.surface == "oldMod" and w.partner and w.tierMessage and w.saved == "") "tier_notice"
    else ""
  type View = { row: str, since: int, memberWarnings: int, otherWarnings: int, frozenWarnings: int,
    tierLines: int, tierMessage: bool, saved: str, diagnostic: bool, held: bool,
    partner: bool, noticeSaved: str, noticeReported: str }
  pure def project(s: Status): View = {
    val f = s.fact
    val w = packet(s)
    val short = compact.contains(s.surface)
    val p = if (short) modLine(s,w) else w.profile
    val since = if (p == "AGY_PROFILE_UNKNOWN") onset(f,s.now)
      else if (p == "profile_failed") f.failed else if (p == "profile_pending") f.requested else -1
    val legacy = s.surface == "legacy"
    val compatibility = if (legacy and w.inlineWarning) 1 else 0
    val warningLine = if (p == "profile_warning" and not(legacy)) 1 else 0
    val selected = if (not(legacy) and (if (short) p == "tier_notice" else w.tier)) 1 else 0
    val inline = if (legacy and w.tierMessage) 1 else 0
    val diagnostic = visibleTo(s,f) and f.host == "codex" and mismatch(f.tier)
    { row: p, since: since, memberWarnings: warningLine+compatibility,
      otherWarnings: if (warning(s,s.other)) 1 else 0, frozenWarnings: if (s.frozen) 1 else 0,
      tierLines: selected+inline, tierMessage: w.tierMessage, saved: if (diagnostic) f.tier.saved else "",
      diagnostic: diagnostic, held: false, partner: w.partner, noticeSaved: w.saved, noticeReported: w.reported }
  }
  pure val times = Map("ms" -> 1,"before" -> 299999,"five" -> quiet,"day" -> 86400000)
  pure val cuts = Set("restart","handoff","upgrade")
  pure val reads = Set("read","status","get","oldReport")
  pure val actions = Set("set","verified","observed","adopt","warn","failed","unknown","retryCheck",
    "legacyUnknown","legacyVerified","missingUpdate","futureUpdate","ownerUser","leave","archive","rejoin",
    "issuerLeave","current","pair","room","promote","lostPartner","freeze","foreground","background","initialTier","setTier",
    "exact","wrong","unmapped","noReport","turnEnd","startRead","published","priorPublished","endpoint","viewerRejoin","refreshViewer")
  pure val events = times.keys().union(cuts).union(viewers).union(surfaces).union(barStates).union(reads).union(actions)
  pure def update(s: Status,f: Fact): Status = { ...s, fact: f, revision: s.revision+1 }
  pure def advance(s: Status,e: str): Status = {
    val f = s.fact
    val t = f.tier
    if (times.keys().contains(e)) { ...s, now: s.now+times.get(e) }
    else if (surfaces.contains(e)) { ...s, surface: e }
    else if (barStates.contains(e)) { ...s, bar: e }
    else if (viewers.contains(e)) { ...s, viewer: e }
    else if (e == "room" or e == "pair") { ...s, relation: e, partner: e == "pair" }
    else if (e == "promote" and s.relation == "pair") { ...s, relation: "room" }
    else if (e == "lostPartner") { ...s, partner: false }
    else if (e == "freeze") { ...s, frozen: true }
    else if (e == "current") { ...s, generation: f.member }
    else if (e == "foreground" or e == "background") { ...s, foreground: e == "foreground" }
    else if (e == "viewerRejoin") { ...s, viewerGeneration: s.viewerGeneration+1, partner: false }
    else if (e == "refreshViewer") { ...s, observer: s.viewerGeneration }
    else if (cuts.contains(e)) update({ ...s, epoch: s.epoch+1 },migrate(f,s.now))
    else if (e == "endpoint") { ...s, revision: s.revision+1 }
    else if (Set("ownerUser","leave","archive","issuerLeave").contains(e))
      update({ ...s, partner: s.partner and not(Set("leave","archive").contains(e)) },
        { ...f, owner: f.owner and e != "ownerUser", joined: f.joined and not(Set("leave","archive").contains(e)),
        warning: false, state: "", unknownAt: -1, failed: -1, tier: empty })
    else if (e == "rejoin" and not(f.joined)) update(s,{ ...f, member: f.member+1, joined: true, state: "applied" })
    else if (not(f.joined and f.owner)) s
    else if (e == "set") update(s,{ ...f, state: "pending", requested: s.now, updated: s.now,
      unknownAt: -1, failed: -1, warning: false, tier: empty })
    else if (e == "unknown") update(s,unknown(f,s.now))
    else if (e == "legacyUnknown" and f.host == "agy") update(s,{ ...unknown(f,s.now), unknownAt: -1 })
    else if (e == "missingUpdate" or e == "futureUpdate") update(s,{ ...f, updated: if (e == "missingUpdate") -1 else s.now+1 })
    else if (e == "retryCheck" and f.state == "unknown")
      update(s,{ ...f, updated: s.now, unknownAt: onset(f,s.now) })
    else if (e == "failed" and f.state != "failed")
      update(s,{ ...f, state: "failed", failed: s.now, warning: false, unknownAt: -1 })
    else if (Set("observed","adopt","verified","warn","legacyVerified").contains(e))
      update(s,{ ...f, state: if (e == "legacyVerified") e else "applied", warning: e == "warn" or e == "legacyVerified",
        failed: -1, unknownAt: -1 })
    else if (f.host != "codex" or f.state != "applied") s
    else if (e == "initialTier" and t.wanted == "" or e == "setTier")
      update(s,{ ...f, tier: { wanted: "fast", saved: "", since: s.now, done: false } })
    else if (e == "startRead" and mismatch(t))
      { ...s, previous: s.poll, poll: { id: s.poll.id+1, epoch: s.epoch, revision: s.revision } }
    else if (e == "published" or e == "priorPublished") {
      val result = if (e == "published") s.poll else s.previous
      if (result.id == s.poll.id and result.epoch == s.epoch and result.revision == s.revision)
        update(s,{ ...f, tier: tierResult(t,"priority",s.now) }) else s
    }
    else if (e == "turnEnd" and t.wanted != "" and t.saved == "" and not(t.done)) update(s,{ ...f, tier: { ...t, done: true } })
    else if (Set("exact","wrong","unmapped","noReport").contains(e)) {
      val result = tierResult(t,if (e == "exact") "priority" else if (e == "wrong") "default"
        else if (e == "unmapped") "future" else "",s.now)
      if (result == t) s else update(s,{ ...f, tier: result })
    }
    else s
  }
  pure def path(s: Status,es: List[str]): Status = es.foldl(s,(a,e) => advance(a,e))
  pure def legal(s: Status,e: str): bool = {
    val t = advance(s,e)
    val v = project(t)
    and {
      not(v.held), v.memberWarnings <= 1, v.otherWarnings == 0, v.tierLines <= 1,
      compact.contains(t.surface) implies v.memberWarnings+v.tierLines <= 1,
      (v.tierMessage or v.tierLines > 0) implies (visibleTo(t,t.fact) and t.fact.tier.since >= 0 and
        not(t.fact.tier.done) and t.now-t.fact.tier.since < quiet),
      (not(visibleTo(t,t.fact))) implies (v.memberWarnings == 0 and v.row == "" and v.tierLines == 0 and not(v.diagnostic)),
      (v.tierLines > 0) implies (t.fact.host == "codex" and mismatch(t.fact.tier) and v.diagnostic),
      (v.row == "AGY_PROFILE_UNKNOWN") implies (t.fact.host == "agy" and v.since >= t.fact.requested and t.now-v.since >= quiet),
      (v.row == "profile_failed") implies (t.fact.failed >= 0 and t.now-v.since < quiet),
      (reads.contains(e) or e == "priorPublished" or e == "noReport") implies (t == s and v == project(s)),
    }
  }
  pure val pending = path(agy,["set","day"])
  pure val old = advance(pending,"legacyUnknown")
  pure val open = advance(pending,"unknown")
  pure val warningState = path(codex,["warn","freeze","initialTier"])
  pure val cases = Set(agy,codex,pending,old,open,warningState,advance(warningState,"leave"),
    path(codex,["setTier","startRead"]),path(warningState,["ownerUser","upgrade"]),
    path(agy,["set","failed","before"]),path(old,["upgrade","five"]),path(warningState,["unmapped","day"]))
  var book: Status
  var state: View
  var event: str
  action init(h: str): bool = all { book' = initial(h), state' = project(initial(h)), event' = h }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }

  run safetyTest = init("codex").expect(cases.forall(s => events.forall(e => legal(s,e))))
  run originTest = init("agy").expect(cuts.forall(c => {
    val s = path(old,[c,"before","retryCheck"])
    val t = path(s,["ms","retryCheck",c])
    and {
      row(pending) == "profile_pending", row(s) == "", row(t) == "AGY_PROFILE_UNKNOWN",
      project(t).since == pending.now, row(advance(t,"foreground")) == "",
      row(advance(t,"observed")) == "", row(advance(t,"failed")) == "profile_failed",
      Set("missingUpdate","futureUpdate").forall(e => path(old,[e,c]).fact.unknownAt == old.fact.requested),
    }
  }))
  run audienceTest = init("codex").expect(hosts.forall(h => Set("room","pair").forall(relation =>
    viewers.forall(viewer => surfaces.forall(surface => {
      val s = path(initial(h),["warn","freeze",relation,viewer,surface])
      val v = project(s)
      val expectWarning = Set("peer","self").contains(viewer)
      v.frozenWarnings == 1 and v.otherWarnings == 0 and v.memberWarnings == (if (expectWarning) 1 else 0) and
        Set("observed","adopt","verified","issuerLeave","ownerUser","archive","leave").forall(e =>
          project(advance(s,e)).memberWarnings == 0)
    })))))
  run generationTest = init("agy").expect(hosts.forall(h => {
    val stale = path(initial(h),["warn","leave","rejoin","warn"])
    val fresh = advance(stale,"current")
    val oldViewer = advance(fresh,"viewerRejoin")
    project(stale).memberWarnings == 0 and project(fresh).memberWarnings == 1 and
      project(oldViewer).memberWarnings == 0 and project(advance(oldViewer,"refreshViewer")).memberWarnings == 1 and
      project(path(fresh,["ownerUser","upgrade","observed"])).memberWarnings == 0
  }))
  run tierTest = init("codex").expect(Set("initialTier","setTier").forall(start => cuts.forall(c =>
    Set("noReport","wrong","unmapped").forall(report => {
      val first = path(codex,[start,report,c,"before",report])
      val finalState = path(first,["ms",c,report])
      and {
        surfaces.forall(surface => project(advance(first,surface)).tierLines == 1 and
          project(advance(finalState,surface)).tierLines == 0),
        project(finalState).diagnostic, not(project(advance(first,"exact")).diagnostic),
        (report == "noReport") implies project(advance(first,"turnEnd")).tierLines == 0,
      }
    }))) and canonical("fast") == canonical("priority") and canonical("standard") == canonical("default") and
      canonical("flex") != canonical("default"))
  run staleTierTest = init("codex").expect(cuts.union(Set("endpoint","setTier","set")).forall(e => {
    val s = path(codex,["initialTier","startRead",e])
    val stale = advance(s,"published")
    stale.fact == s.fact and (e == "set" or
      not(project(path(stale,["startRead","published"])).diagnostic))
  }))
  run compactTest = init("codex").expect(Set("noReport","wrong","unmapped").forall(report => {
    val both = path(codex,["warn","initialTier",report])
    val old = path(both,["oldMod","pair","barMissing"])
    val expired = advance(old,"five")
    and {
      surfaces.exclude(compact).forall(surface => {
        val full = project(advance(both,surface))
        full.tierLines == 1 and full.memberWarnings == 1
      }),
      compact.forall(surface => {
        val short = advance(both,surface)
        val blocked = advance(short,"barBlocked")
        project(short).row == "tier_notice" and project(short).memberWarnings == 0 and
          project(blocked).row == "" and project(blocked).tierLines == 0 and
          project(path(blocked,["five","barReady"])).row == "profile_warning"
      }),
      project(old).tierLines == (if (report == "unmapped") 0 else 1),
      project(old).noticeReported == (if (report == "wrong") "standard" else ""),
      project(old).noticeSaved == (if (report == "unmapped") "future" else ""),
      project(advance(old,"promote")).tierLines == project(old).tierLines,
      project(path(old,["promote","lostPartner"])).tierLines == 0,
      project(path(old,["promote","viewerRejoin","refreshViewer"])).tierLines == 0,
      project(advance(old,"mod")).tierLines == 0, project(advance(old,"room")).tierLines == 0,
      project(expired).tierLines == 0, project(expired).diagnostic, not(project(expired).tierMessage),
      (report == "noReport") implies not(project(advance(old,"turnEnd")).tierMessage),
    }
  }))
  run delayedTierTest = init("codex").expect(Set("exact","wrong","unmapped").forall(report => {
    val first = path(codex,["initialTier",report,"before","restart"])
    val silent = path(first,["noReport","initialTier","ms","noReport"])
    val concurrent = path(codex,["initialTier","startRead","startRead","priorPublished"])
    and {
      first.fact.tier == silent.fact.tier, project(silent).tierLines == 0,
      project(concurrent).diagnostic, not(project(advance(concurrent,"published")).diagnostic),
      not(project(path(concurrent,["published","noReport","priorPublished"])).diagnostic),
    }
  }))
  run counterexampleTest = init("agy").expect({
    val t = advance(open,"before")
    val tier = path(warningState,["unmapped","day"])
    t.now-t.fact.requested > quiet and row(t) == "" and
      project(advance(warningState,"foreign")).memberWarnings == 0 and
      project(tier).tierLines == 0 and project(tier).diagnostic and
      not(path(agy,["legacyVerified","upgrade"]).fact.warning)
  })

  run migrationReplayTest = init("agy").then(take("set")).then(take("day")).then(take("legacyUnknown"))
    .then(take("upgrade")).then(take("before")).then(take("retryCheck")).expect(state.row == "")
    .then(take("ms")).then(take("handoff")).expect(state.row == "AGY_PROFILE_UNKNOWN" and state.since == 86401000)
    .then(take("observed")).expect(state.row == "")
  run ageReplayTest = init("agy").then(take("set")).then(take("five")).then(take("unknown"))
    .then(take("before")).then(take("status")).expect(state.row == "").then(take("ms"))
    .expect(state.since == 301000).then(take("failed")).expect(state.row == "profile_failed")
    .then(take("before")).then(take("restart")).then(take("ms")).expect(state.row == "")
  run audienceReplayTest = init("claudeChild").then(take("warn")).then(take("freeze")).then(take("mcp"))
    .then(take("foreign")).expect(state.memberWarnings == 0 and state.frozenWarnings == 1)
    .then(take("peer")).then(take("roomCopy")).expect(state.memberWarnings == 1)
    .then(take("global")).then(take("unpaired")).expect(state.memberWarnings == 0)
    .then(take("self")).then(take("adopt")).expect(state.memberWarnings == 0)
  run rejoinReplayTest = init("codex").then(take("warn")).then(take("leave")).then(take("rejoin"))
    .then(take("warn")).expect(state.memberWarnings == 0).then(take("current")).expect(state.memberWarnings == 1)
    .then(take("issuerLeave")).expect(state.memberWarnings == 0)
  run matchReplayTest = init("claudeNative").then(take("warn")).then(take("observed"))
    .then(take("legacyVerified")).then(take("upgrade")).expect(state.memberWarnings == 0)
    .then(take("set")).then(take("five")).then(take("ownerUser")).expect(state.row == "")
  run absentTierReplayTest = init("codex").then(take("initialTier")).then(take("restart")).then(take("noReport"))
    .then(take("mod")).expect(state.tierLines == 1).then(take("turnEnd")).then(take("roomCopy"))
    .expect(state.tierLines == 0 and state.diagnostic).then(take("startRead")).then(take("published"))
    .expect(not(state.diagnostic))
  run unknownTierReplayTest = init("codex").then(take("setTier")).then(take("unmapped")).then(take("oldMod"))
    .then(take("before")).then(take("handoff")).then(take("unmapped")).expect(state.tierLines == 1)
    .then(take("ms")).then(take("doctor")).expect(state.tierLines == 0 and state.saved == "future")
    .then(take("exact")).expect(not(state.diagnostic))
  run compactReplayTest = init("codex").then(take("warn")).then(take("initialTier")).then(take("oldMod"))
    .expect(state.tierLines == 1 and state.memberWarnings == 0).then(take("mod")).expect(state.row == "tier_notice")
    .then(take("roomCopy")).expect(state.memberWarnings == 1 and state.tierLines == 1)
    .then(take("barBlocked")).then(take("oldMod")).expect(state.row == "")
    .then(take("five")).then(take("barReady")).expect(state.row == "profile_warning" and not(state.tierMessage))
  run compatibilityReplayTest = init("codex").then(take("pair")).then(take("initialTier"))
    .then(take("barMissing")).then(take("oldMod")).expect(state.tierLines == 1)
    .then(take("wrong")).expect(state.tierLines == 1 and state.noticeReported == "standard" and state.noticeSaved == "")
    .then(take("promote")).expect(state.partner and state.tierLines == 1)
    .then(take("unmapped")).expect(state.noticeSaved == "future" and state.tierLines == 0)
    .then(take("setTier")).then(take("turnEnd")).then(take("restart")).expect(not(state.tierMessage))
    .then(take("setTier")).then(take("five")).expect(state.tierLines == 0 and not(state.tierMessage))
  run partnerReplayTest = init("codex").then(take("pair")).then(take("setTier")).then(take("wrong"))
    .then(take("promote")).then(take("oldMod")).then(take("barMissing")).expect(state.tierLines == 1)
    .then(take("lostPartner")).expect(state.tierLines == 0 and state.diagnostic)
    .then(take("barReady")).expect(state.tierLines == 1)
  run staleTierReplayTest = init("codex").then(take("setTier")).then(take("startRead")).then(take("endpoint"))
    .then(take("published")).expect(state.diagnostic).then(take("startRead")).then(take("startRead"))
    .then(take("priorPublished")).expect(state.diagnostic).then(take("published")).then(take("noReport"))
    .expect(not(state.diagnostic))
  run viewerReplayTest = init("codex").then(take("setTier")).then(take("wrong")).then(take("warn"))
    .then(take("viewerRejoin")).expect(state.memberWarnings == 0 and state.tierLines == 0)
    .then(take("refreshViewer")).then(take("noReport")).expect(state.memberWarnings == 1 and state.saved == "default")
    .then(take("five")).then(take("initialTier")).expect(state.tierLines == 0 and state.diagnostic)
  run ownershipReplayTest = init("codex").then(take("warn")).then(take("initialTier")).then(take("ownerUser"))
    .then(take("restart")).then(take("oldMod")).expect(state.memberWarnings == 0 and state.tierLines == 0 and state.row == "")
}
