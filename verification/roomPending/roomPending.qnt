module roomPending {
  // A 始终是查看者。沿用 replyLifecycle 的策略、事件和 A 的结算结果。
  // 这里只看已提交的事实，不推断正文或回执。旧配对原件已原位升房，A 尚未领取。
  type Copy = { id:str, role:str, policy:str, author:int, recipient:int, phase:str, release:str, result:str, closed:bool }
  type Book = { author:int, recipient:int, paused:bool, rows:List[Copy] }
  type Item = { id:str, addressed:bool, op:bool, reply:bool }
  type Page = { total:int, addressed:int, op:int, items:List[Item] }
  type Frame = { page:Page, mcp:str }
  pure val initial:Book = {author:1,recipient:1,paused:false,rows:[]}
  pure val original = {id:"task",role:"request",policy:"namedA",author:1,recipient:1,
    phase:"accepted",release:"ready",result:"open",closed:false}
  pure val policies = Set("any","named","namedA","legacy","legacyTopic")
  pure def projectItem(s:Book,c:Copy):Item = {
    id:c.id, addressed:Set("request","notice").contains(c.role), op:c.role=="op",
    reply:c.role=="request" and c.result=="open" and not(c.closed) and c.author==s.author
  }
  // 资格先过滤，点名和用户转达同一优先级，组内沿用原入库顺序。全量计数不受展示上限影响。
  pure def page(s:Book):Page = {
    val pending = s.rows.select(c => not(s.paused) and c.recipient==s.recipient and
      c.phase=="accepted" and c.release=="ready")
    val items = pending.foldl([], (xs,c) => xs.append(projectItem(s,c)))
    val priority = items.select(i => i.addressed or i.op)
    val ordered = priority.concat(items.select(i => not(i.addressed or i.op)))
    {total:items.length(),addressed:items.select(i => i.addressed).length(),op:items.select(i => i.op).length(),
      items:ordered.foldl([], (xs,i) => if (xs.length()<5) xs.append(i) else xs)}
  }
  // 每帧读一次。同一 MCP 会话对比可见摘要，年龄变化不计。即使只变了 reply 也必须发完整摘要。
  pure def frame(s:Book,t:Book):Frame = {
    val p = page(t)
    {page:p,mcp:if (p.total==0) "empty" else if (s.recipient==t.recipient and p==page(s)) "unchanged" else "full"}
  }
  pure def extra(id:str,role:str):Copy = { ...original,id:id,role:role }
  pure val mixed = [extra("cc1","observer"),original,extra("op","op"),extra("cc2","observer"),
    extra("note","notice"),extra("other","request"),extra("cc3","observer")]
  // 回放只保留这些原件待读。答复、续信、结案和重开的辅助信件在本次观察前已读。
  pure def change(c:Copy,e:str):Copy =
    if (c.id!="task") c
    else if (e=="read") { ...c,phase:"contextObserved" }
    else if (e=="claim") { ...c,phase:"sending" }
    else if (e=="release") { ...c,release:"ready" }
    else if (e=="close" or e=="reopen") { ...c,closed:e=="close" }
    else if (c.result!="open") c
    else if (e=="withdraw") { ...c,result:"withdrawn" }
    else if (e=="linkA") { ...c,result:"answered" }
    else if (e=="bookA" and Set("legacy","legacyTopic").contains(c.policy)) { ...c,result:"booked" }
    else if (e=="resolveB" and c.policy=="any") { ...c,result:"peer" }
    else c
  pure def advance(s:Book,e:str):Book =
    if (policies.contains(e)) { ...s,rows:[{ ...original,policy:e }] }
    else if (e=="mixed") { ...s,rows:mixed }
    else if (e=="namedB") { ...s,rows:[extra("task","notice")] }
    else if (e=="deferred") { ...s,rows:[{ ...original,role:"observer",release:"deferred" }] }
    else if (e=="pause" or e=="resume") { ...s,paused:e=="pause" }
    else if (e=="authorLeft") { ...s,author:0 }
    else if (e=="authorRejoin") { ...s,author:2 }
    else if (e=="rejoinA") { ...s,recipient:2 }
    else if (e=="fresh") { ...s,rows:s.rows.append({ ...original,id:"fresh",recipient:s.recipient,author:s.author }) }
    else { ...s,rows:s.rows.foldl([], (xs,c) => xs.append(change(c,e))) }

  var book:Book
  var event:str
  var state:Frame
  action init = all {book'=initial,event'="init",state'=frame(initial,initial)}
  action take(e:str):bool = {
    val t = advance(book,e)
    all {book'=t,event'=e,state'=frame(book,t)}
  }

  // 资格失效的收件人看不到旧件。原作者离开仅结束义务，原件仍按原资格发布。
  run audienceTest = init.expect(tuples(Set(1,2),Set("ready","deferred","cancelled"),Set(false,true),
    Set("accepted","sending","runtimeQueued","unknown","held","refused","expired","contextObserved","responded"))
    .forall(((r,g,p,d)) => {
      val s = { ...initial,recipient:r,paused:p,rows:[{ ...original,phase:d,release:g }] }
      val visible = r==1 and g=="ready" and not(p) and d=="accepted"
      and {
        page(s).total==(if (visible) 1 else 0),
        not(visible) implies page(s)==page(initial),
        advance(s,"peek")==s,
        frame(s,s).mcp==(if (visible) "unchanged" else "empty"),
      }
    }))
  run obligationTest = init.expect(tuples(Set("open","peer","answered","booked","withdrawn"),
    Set("request","notice","observer","op"),Set(false,true),Set(0,1,2)).forall(((r,k,c,a)) => {
      val s = { ...initial,author:a,rows:[{ ...original,result:r,role:k,closed:c }] }
      val p = page(s)
      val owed = k=="request" and r=="open" and not(c) and a==1
      and {
        p.total==1 and p.items.length()==1 and p.items.head().id=="task",
        p.addressed==(if (k=="observer" or k=="op") 0 else 1),
        p.op==(if (k=="op") 1 else 0),
        p.items.head().reply==owed,
        frame(s,advance(s,"withdraw")).mcp==(if (owed) "full" else "unchanged"),
        advance(s,"peek")==s,
      }
    }))
  run orderTest = init.expect({
    val s = advance(initial,"mixed")
    val p = page(s)
    val task = p.items.head()
    val t = advance(s,"withdraw")
    val beyond = { ...initial,rows:[extra("a","notice"),extra("b","notice"),extra("c","notice"),
      extra("d","notice"),extra("e","notice"),original] }
    and {
      p.total==7 and p.addressed==3 and p.op==1,
      p.items.foldl([], (xs,i) => xs.append(i.id))==["task","op","note","other","cc1"],
      page(t)=={ ...p,items:[{ ...task,reply:false }].concat(p.items.tail()) },
      frame(s,t).mcp=="full" and frame(t,t).mcp=="unchanged",
      page(beyond).addressed==6 and frame(beyond,advance(beyond,"withdraw")).mcp=="unchanged",
    }
  })
  run promotedReplayTest = init.then(take("legacy")).then(take("peek")).expect(state.mcp=="unchanged")
    .then(take("withdraw")).expect(state.mcp=="full" and not(state.page.items.head().reply))
    .then(take("peek")).then(take("read")).expect(state.mcp=="empty")
  run bookedReplayTest = init.then(take("legacy")).then(take("bookA"))
    .expect(state.mcp=="full" and not(state.page.items.head().reply)).then(take("peek"))
  run anyReplayTest = init.then(take("any")).then(take("resolveB")).expect(state.mcp=="full")
    .then(take("peek")).expect(not(state.page.items.head().reply))
  run namedReplayTest = init.then(take("named")).then(take("resolveB")).expect(state.mcp=="unchanged")
    .then(take("linkA")).expect(state.mcp=="full" and not(state.page.items.head().reply)).then(take("peek"))
  run addressedReplayTest = init.then(take("namedB")).expect(state.page.addressed==1 and not(state.page.items.head().reply))
    .then(take("peek")).then(take("claim")).expect(state.mcp=="empty")
  run topicReplayTest = init.then(take("namedA")).then(take("close")).expect(not(state.page.items.head().reply))
    .then(take("reopen")).expect(state.page.items.head().reply).then(take("close"))
    .then(take("withdraw")).then(take("reopen")).expect(not(state.page.items.head().reply))
  run legacyTopicReplayTest = init.then(take("legacyTopic")).then(take("close")).expect(state.mcp=="full")
    .then(take("reopen")).expect(state.mcp=="full" and state.page.items.head().reply)
  run authorReplayTest = init.then(take("namedA")).then(take("authorLeft")).expect(state.mcp=="full")
    .then(take("authorRejoin")).expect(state.mcp=="unchanged").then(take("fresh"))
    .expect(not(state.page.items[0].reply) and state.page.items[1].reply)
  run audienceReplayTest = init.then(take("namedA")).then(take("pause")).then(take("resume"))
    .expect(state.mcp=="full").then(take("rejoinA")).expect(state.mcp=="empty")
    .then(take("fresh")).expect(state.page.total==1 and state.page.items.head().reply)
  run releaseReplayTest = init.then(take("deferred")).expect(state.mcp=="empty")
    .then(take("release")).expect(state.page.total==1 and state.page.addressed==0).then(take("peek"))
  run orderedReplayTest = init.then(take("mixed")).then(take("withdraw")).then(take("peek")).then(take("read"))
}
