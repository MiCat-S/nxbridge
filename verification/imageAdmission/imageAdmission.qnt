module imageAdmission {
  // 同一原生结果可合并多封信。候选按顺序去重，仅来自已授权的信件。
  // seen - count 是仍须以引用交付的数量下界。seen 在 9 饱和，后续候选仍可占未用额度。
  // raw 计快照原字节，sent 计内联原图或预览字节，encoded 计各自填充后的 Base64。
  // 预览成功仍按来源扣原图额度。预览不可用、超时或编码失败按原线路的超限处理。
  type Batch = { phase: str, seen: int, count: int, raw: int, sent: int, encoded: int, path: bool }
  pure val initial = { phase: "open", seen: 0, count: 0, raw: 0, sent: 0, encoded: 0, path: false }
  pure val cap = 16 * 1024 * 1024
  // 批次以一次交付的线路为准。轨迹、闭包和提交上限使用同一组固定线路，不得跨线路借用容量。
  pure val samples = Map(
    "agy" -> Set("half","exact","over"),
    "mod" -> Set("narrow","preview","mod"),
    "legacy" -> Set("line"),
    "direct" -> Set("direct","screen","limitPreview","limitFailed"),
    "pickup" -> Set("pickup","screen","limitPreview","limitFailed"),
    "edge" -> Set("fit","short","aligned"))
  pure def images(r: str): Set[str] = samples.get(r).union(Set("one","otherFormat","missing"))
  pure val previews = Set("preview","limitPreview")
  pure val ordinary = 2 * 1024 * 1024
  pure val imageWire = 8 * 1024 * 1024
  pure val hookReserve = 256 * 1024
  pure val hint = 16 * 1024
  pure val revoke = Set("unknown","rejected","changed")
  pure def events(r: str): Set[str] = images(r).union(revoke).union(Set("submit","otherMember"))
  pure def bytes(e: str): int =
    if (e == "half" or e == "narrow" or e == "preview") cap / 2 else if (e == "exact") cap
    else if (e == "line" or e == "mod") 2 * 1024 * 1024
    else if (e == "direct" or e == "pickup") 6016 * 1024
    else if (e == "screen") 5 * 1024 * 1024
    else if (e == "limitPreview" or e == "limitFailed") 6 * 1024 * 1024
    else if (e == "over") cap + 1 else if (e == "aligned") 3 else 1
  pure def delivered(e: str): int = if (previews.contains(e)) 1024 else bytes(e)
  pure def base64(n: int): int = 4 * ((n + 2) / 3)
  // 每轮用实际线路上限减去完整候选封套中除 Base64 外的字节（含余图清单）。
  // 8 和 7 代表两张各一字节的图恰好能放下与差一字节，4 可容纳一组无填充的三字节。
  // 未核实大图回执能力的 MCP 沿用旧上限。直注与取图分别量完整封套，非图片字段取 1 KiB 代表值。
  // 取图另计未读摘要，并给宿主回传同一份结果的 PostToolUse 留空间。
  pure def capacity(r: str): int = if (r == "mod") (4096 - 256) * 1024
    else if (r == "legacy") ordinary - hookReserve - hint - 1024
    else if (r == "direct") imageWire - 1024
    else if (r == "pickup") imageWire - hookReserve - hint - 1024
    else if (r == "edge") 8 else 31 * 1024 * 1024
  pure def room(r: str, e: str): int = if (e == "short") 7 else if (e == "aligned") 4 else capacity(r)
  pure def add(r: str, s: Batch, e: str): Batch = {
    val n = bytes(e)
    val k = delivered(e)
    val candidate = { ...s, seen: if (s.seen < 9) s.seen + 1 else 9, path: s.path or (s.phase == "open" and previews.contains(e)) }
    if (s.phase != "open" or e == "otherFormat" or e == "missing") candidate
    else if (n > cap or base64(k) > room(r,e)) { ...candidate, path: true }
    else if (s.count >= 8 or s.raw + n > cap or s.encoded + base64(k) > room(r,e)) candidate
    else { ...candidate, count: s.count + 1, raw: s.raw + n, sent: s.sent + k, encoded: s.encoded + base64(k) }
  }
  // 线路、模型、成员代次改变或图片许可撤销时，先前已准备好的像素和本地路径也必须撤掉。
  // otherMember 仅代表不共享授权证据的拒绝。共享探测被撤销属于 rejected。
  // submit 为渲染器交出最终结果的边界，后续宿主写入仍受投递和线路检查约束。
  pure def advance(r: str, s: Batch, e: str): Batch =
    if (s.phase == "sent") s
    else if (e == "submit") { ...s, phase: "sent" }
    else if (revoke.contains(e)) { ...initial, seen: s.seen, phase: "refs" }
    else if (images(r).contains(e)) add(r,s,e)
    else s
  pure def safe(r: str, s: Batch): bool = and {
    0 <= s.count and s.count <= s.seen and s.count <= 8 and s.seen <= 9,
    s.count <= s.sent and s.sent <= s.raw and s.raw <= 16777216,
    s.encoded <= capacity(r),
    s.encoded % 4 == 0 and s.sent <= (s.encoded / 4) * 3 and (s.encoded / 4) * 3 <= s.sent + 2 * s.count,
    (s.phase == "refs") implies (s.count == 0 and not(s.path)),
    (s.path) implies (s.count < s.seen or s.sent < s.raw),
    (s.sent < s.raw) implies s.path,
  }
  pure def legal(r: str, s: Batch, e: str): bool = {
    val t = advance(r,s,e)
    val offered = s.phase != "sent" and images(r).contains(e)
    // 以剩余的完整四字符组反算原字节容量，独立于正向编码预算。
    val eligible = offered and s.phase == "open" and e != "missing" and e != "otherFormat"
      and s.count < 8 and bytes(e) <= 16777216 - s.raw and (room(r,e) - s.encoded) / 4 * 3 >= delivered(e)
    and {
      (s.phase == "sent" or e == "otherMember") implies t == s,
      t.seen == s.seen + (if (offered and s.seen < 9) 1 else 0),
      (t.count > s.count) == eligible,
      eligible implies (t.raw == s.raw + bytes(e) and t.sent == s.sent + delivered(e) and t.count == s.count + 1 and t.encoded <= room(r,e)
        and t.encoded - s.encoded == 4 * (delivered(e) / 3) + (if (delivered(e) % 3 == 0) 0 else 4)),
      (offered and not(eligible)) implies (t.raw == s.raw and t.sent == s.sent and t.count == s.count and t.encoded == s.encoded),
      (offered and t.path) == (offered and (s.path or
        (s.phase == "open" and Set("over","narrow","preview","line","pickup","limitPreview","limitFailed").contains(e)))),
      (revoke.contains(e) and s.phase != "sent") implies (t.phase == "refs" and not(t.path) and t.count == 0),
      (e == "submit") implies t == { ...s, phase: "sent" },
    }
  }
  // 首次大图取件须先在同一 MCP 进程观察到已核验根会话和绑定的原生回调。证据失效时不提高旧限额。
  pure def pickupRoute(local: bool, proof: str): str =
    if (local and proof == "sameProcessRootBinding") "pickup" else "legacy"
  // 仅扣合法 image.data 的 ASCII 字节。wrapper 含 RPC、进程、目录、线程、鉴权和整行剩余字段。
  type Hook = { source: str, identity: str, texts: List[str], size: int, pictures: int }
  pure def project(h: Hook, wrapper: int): Set[Hook] = {
    val reduced = { ...h, size: h.size - h.pictures, pictures: 0 }
    if (Set("ownRead","ownReceive").contains(h.source) and h.pictures > 0 and
        h.size <= imageWire and reduced.size + wrapper <= ordinary) Set(reduced) else Set()
  }
  pure def hookSafe(source: str, total: int, retained: int, wrapper: int): bool = {
    val h = { source: source, identity: "original", texts: ["receipt","label","hint"],
      size: total, pictures: total - retained }
    val projected = project(h,wrapper)
    and {
      projected.forall(t => t.identity == h.identity and t.source == h.source and t.texts == h.texts and
        t.pictures == 0 and t.size == retained and t.size + wrapper <= 2097152),
      (projected.size() == 1) == ((source == "ownRead" or source == "ownReceive") and
        total > retained and total <= 8388608 and retained <= 2097152 - wrapper),
    }
  }
  run hookTest = init.expect(Set("ownRead","ownReceive","foreign","otherEvent","malformed").forall(src =>
    Set(512,4096).forall(w => Set(ordinary + 1, imageWire, imageWire + 1).forall(n =>
      Set(1, ordinary - w, ordinary - w + 1, ordinary, n).forall(k => hookSafe(src,n,k,w))))))
  run codexTest = init.expect(and {
    pickupRoute(true,"sameProcessRootBinding") == "pickup",
    pickupRoute(false,"sameProcessRootBinding") == "legacy",
    Set("fresh","unknown","differentBinding","differentRoot","oldProcess","command").forall(p => pickupRoute(true,p) == "legacy"),
    bytes("direct") == bytes("pickup"),
    base64(bytes("direct")) <= capacity("direct"),
    base64(bytes("pickup")) > capacity("pickup"),
    base64(bytes("screen")) <= capacity("pickup"),
    base64(bytes("limitPreview")) == 8388608 and capacity("direct") < 8388608,
    capacity("pickup") + 1024 + hint + hookReserve == 8388608,
    capacity("direct") + 1024 == 8388608,
    capacity("legacy") + 1024 + hint + hookReserve == 2097152,
  })
  // 持久历史与注入请求分开计量。只有正确的输出数组内合法 input_image.image_url 计入减免。
  // wrong 包含错会话、非法 UTF-8/JSON、NUL、重键、错归属、错序、重复、缺图或无效 zstd 帧。
  type Record = { bytes: int, exempt: int, calls: int, outputs: int, wrong: bool, afterCall: bool, texts: List[str] }
  pure val historyCap = imageWire + hookReserve
  pure val largeLine = { bytes: historyCap, exempt: historyCap - ordinary, calls: 1, outputs: 1,
    wrong: false, afterCall: true, texts: ["messages+room_receipt","label","notices"] }
  pure def receipt(row: Record): List[str] =
    if (row.calls != 1 or row.outputs != 1 or not(row.afterCall) or row.wrong) []
    else if (row.bytes > historyCap or row.exempt <= 0 or row.bytes - row.exempt > ordinary) []
    else row.texts
  run historyProjectionTest = init.expect(and {
    receipt(largeLine) == largeLine.texts,
    receipt({ ...largeLine, exempt: largeLine.exempt - 1 }) == [],
    receipt({ ...largeLine, bytes: historyCap + 1, exempt: largeLine.exempt + 1 }) == [],
    receipt({ ...largeLine, exempt: 0 }) == [],
    receipt({ ...largeLine, wrong: true }) == [],
    receipt({ ...largeLine, afterCall: false }) == [],
    Set(0,2).forall(n => receipt({ ...largeLine, calls: n }) == [] and receipt({ ...largeLine, outputs: n }) == []),
  })
  // 明文从已验证调用后的游标读取一条大输出；无游标时先反查早期轮次。偏移量以行首为零。
  // seek 是反查剩余量，read 是缓存已读量，saved 是可跨次持久化的完整行边界。未查完不等于未提交。
  type Scan = { seek: int, read: int, saved: int, scanning: bool, pending: bool, proof: List[str] }
  pure def startScan(back: int): Scan =
    { seek: back, read: 0, saved: 0, scanning: false, pending: false, proof: [] }
  pure def scan(s: Scan, available: int, row: Record, budget: int): Scan = {
    val back = if (s.seek <= budget) s.seek else budget
    val forward = if (available - s.read < budget - back) available - s.read else budget - back
    val pos = s.read + forward
    val finished = pos == row.bytes
    { seek: s.seek - back, read: pos, saved: if (finished and not(row.wrong)) pos else s.saved,
      scanning: (s.seek > back or pos < available) and back + forward > 0,
      pending: s.seek == back and pos == available and not(finished),
      proof: if (finished) receipt(row) else [] }
  }
  pure def checkScan(start: int, limit: int): bool = {
    val origin = startScan(start)
    val incomplete = 1.to(6).fold(origin,(s,_) => scan(s,historyCap - 1,largeLine,limit))
    val partial = scan(origin,historyCap,largeLine,limit)
    val done = scan(incomplete,historyCap,largeLine,limit)
    val restored = 1.to(6).fold(startScan(0),(s,_) => scan(s,historyCap,largeLine,limit))
    and {
      start - partial.seek + partial.read <= 8388608,
      partial.scanning and partial.saved == 0 and partial.proof == [],
      not(incomplete.scanning) and incomplete.pending and incomplete.read == historyCap - 1,
      incomplete.saved == 0 and incomplete.proof == [],
      done.saved == historyCap and not(done.scanning or done.pending) and done.proof == largeLine.texts,
      restored == done,
      scan(incomplete,historyCap,{ ...largeLine, wrong: true },limit).proof == [],
      scan(incomplete,historyCap,{ ...largeLine, wrong: true },limit).saved == 0,
    }
  }
  run historyProgressTest = init.expect(Set(0,historyCap).forall(start =>
    Set(4 * 1024 * 1024,8 * 1024 * 1024).forall(limit => checkScan(start,limit))))
  // 4 MiB 尾扫只补充正向证明。跨行回看必须找到同一文件版本的调用，不能覆盖主扫描已知冲突或推进游标。
  pure def supplement(row: Record, sameFile: bool, known: bool): List[str] =
    if (sameFile and not(known)) receipt(row) else []
  run historySuffixTest = init.expect(and {
    largeLine.bytes > 4194304,
    supplement(largeLine,true,false) == largeLine.texts,
    supplement(largeLine,false,false) == [],
    supplement(largeLine,true,true) == [],
    supplement({ ...largeLine, calls: 0 },true,false) == [],
    supplement({ ...largeLine, outputs: 2 },true,false) == [],
  })
  pure def extend(r: str, xs: Set[Batch]): Set[Batch] = xs.union(xs.map(s => events(r).map(e => advance(r,s,e))).flatten())
  pure def closed(r: str): bool = {
    val reachable = 1.to(11).fold(Set(initial),(xs,_) => extend(r,xs))
    and {
      extend(r,reachable) == reachable,
      reachable.forall(s => safe(r,s) and events(r).forall(e => legal(r,s,e))),
      (r != "edge") implies reachable.exists(s => s.phase == "sent" and s.seen == 9 and s.count == 8),
      (r == "agy") implies reachable.exists(s => s.phase == "sent" and s.raw == 16777216 and s.count == 2),
    }
  }
  var state: Batch
  var event: str
  var route: str
  action begin(r: str): bool = all { state' = initial, event' = "init", route' = r }
  action init = begin("agy")
  action take(e: str): bool = all { events(route).contains(e), state' = advance(route,state,e), event' = e, route' = route }
  action step = { nondet e = events(route).oneOf() take(e) }
  run closureTest = init.expect(samples.keys().forall(r => closed(r)))
  run exactReplayTest = init.then(take("exact")).then(take("one")).then(take("submit")).then(take("changed"))
  run halfReplayTest = init.then(take("half")).then(take("half")).then(take("one")).then(take("submit"))
  run partialReplayTest = init.then(take("one")).then(take("exact")).then(take("one")).then(take("submit"))
  run mixedReplayTest = init.then(take("over")).then(take("missing")).then(take("otherFormat"))
    .then(take("one")).then(take("otherMember")).then(take("submit"))
  run narrowReplayTest = begin("mod").then(take("narrow")).then(take("one")).then(take("submit"))
  run previewReplayTest = begin("mod").then(take("preview")).then(take("preview")).then(take("one")).then(take("submit"))
  run withdrawnReplayTest = begin("mod").then(take("preview")).then(take("rejected")).then(take("submit"))
  run lineReplayTest = begin("legacy").then(take("line")).then(take("submit"))
  run directReplayTest = begin("direct").then(take("direct")).then(take("submit"))
  run pickupReplayTest = begin("pickup").then(take("pickup")).then(take("screen")).then(take("submit"))
  run codexPreviewReplayTest = begin("direct").then(take("limitPreview")).then(take("submit"))
  run codexFallbackReplayTest = begin("direct").then(take("limitFailed")).then(take("submit"))
  run codexRevokedReplayTest = begin("pickup").then(take("screen")).then(take("changed")).then(take("submit"))
  run modReplayTest = begin("mod").then(take("mod")).then(take("submit"))
  run paddingReplayTest = begin("edge").then(take("one")).then(take("short")).then(take("fit")).then(take("submit"))
  run alignedReplayTest = begin("edge").then(take("aligned")).then(take("submit"))
  run countReplayTest = init.then(take("one")).then(take("one")).then(take("one")).then(take("one"))
    .then(take("one")).then(take("one")).then(take("one")).then(take("one")).then(take("one")).then(take("submit"))
  run skipReplayTest = init.then(take("otherFormat")).then(take("one")).then(take("one")).then(take("one"))
    .then(take("one")).then(take("one")).then(take("one")).then(take("one")).then(take("one")).then(take("submit"))
  run lateReplayTest = init.then(take("otherFormat")).then(take("otherFormat")).then(take("otherFormat"))
    .then(take("otherFormat")).then(take("otherFormat")).then(take("otherFormat"))
    .then(take("otherFormat")).then(take("otherFormat")).then(take("otherFormat")).then(take("one")).then(take("submit"))
  run changedReplayTest = init.then(take("one")).then(take("over")).then(take("changed"))
    .then(take("one")).then(take("submit"))
  run unknownReplayTest = init.then(take("unknown")).then(take("over")).then(take("one")).then(take("submit"))
  run rejectedReplayTest = init.then(take("exact")).then(take("rejected")).then(take("submit"))
}
