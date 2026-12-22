module roomRoster {
  // 两个房间和一条可移动的成员记录。名单按行投影；同一房间的任一成员写入均撤销整份名单。
  // 时间戳代表公开行内容，0 表示缺席。离开和归档只影响当前名单，历史读取独立。
  type Rows = {room:str,joined:int,left:bool,archived:Set[str]}
  type Frame = {liveA:int,liveB:int,allA:int,allB:int}
  pure val rooms = Set("a","b")
  pure val initial:Rows = {room:"",joined:1,left:false,archived:Set()}
  pure def history(s:Rows,r:str):int = if (s.room==r) s.joined else 0
  pure def live(s:Rows,r:str):int =
    if (s.left or s.archived.contains(r)) 0 else history(s,r)
  pure def frame(s:Rows):Frame =
    {liveA:live(s,"a"),liveB:live(s,"b"),allA:history(s,"a"),allB:history(s,"b")}

  // 热缓存的正确性：任一保留键直接复用旧值，结果仍等于写入后的无缓存投影。
  pure def sound(before:Rows,after:Rows,evicted:Set[str]):bool =
    rooms.forall(r=>evicted.contains(r) or live(before,r)==live(after,r))
  pure val examples = Set("","a","b").map(room=>initial.with("room",room))
    .union(rooms.map(room=>{...initial,room:room,left:true}))
  pure val memberWrites = examples.union(examples.map(s=>s.with("joined",2)))
  pure val masks = Set(Set(),Set("a"),Set("b"),rooms)
  pure val membersSafe = memberWrites.forall(s=>memberWrites.forall(t=>masks.forall(mask=>
    sound(s.with("archived",mask),t.with("archived",mask),Set(s.room,t.room)))))
  pure val roomsSafe = examples.forall(s=>masks.forall(mask=>rooms.forall(r=>
    sound(s.with("archived",mask),s.with("archived",mask.union(Set(r))),Set(r)))))

  var rows:Rows
  var event:str
  var state:Frame
  action observe(e:str,updated:Rows):bool = all {event'=e,rows'=updated,state'=frame(updated)}
  action init = observe("empty",initial)
  action add = observe("join",rows.with("room","a"))
  action move = observe("move",rows.with("room","b"))
  action archive = observe("archive",rows.with("archived",Set("a")))
  run invalidationTest = init.expect(membersSafe and roomsSafe)
  run membershipReplayTest = init.then(add).then(observe("edit",rows.with("joined",2)))
    .then(observe("leave",rows.with("left",true))).then(observe("return",rows.with("left",false)))
    .then(move).then(observe("delete",rows.with("room","")))
    .expect(state==frame(initial))
  run archiveReplayTest = init.then(add).then(archive).expect(state.liveA==0 and state.allA==1)
    .then(observe("restore",rows.with("archived",Set()))).then(observe("cascade",initial))
    .expect(state==frame(initial))
  // 事务内观察到新名单，撤销后恢复原行。外部提交只在新的观察边界读取。
  run transactionReplayTest = init.then(add).then(observe("savepoint",rows.with("room","b")))
    .then(observe("rollback",rows.with("room","a")))
    .then(observe("external",rows.with("room","b")))
    .expect(state.liveA==0 and state.liveB==1)
}
