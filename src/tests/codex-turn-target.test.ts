import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {RECENT_PROGRESS_MS} from '../broker/health/turn-health.js';
import {activeTurnRoutes,turnFamily} from '../broker/recovery/codex-turn-target.js';
import {RpcClient,type RpcMessage} from '../ipc/rpc.js';
import type {Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

const childTurn='child-turn';

function setup(t:TestContext){
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),{store,broker,codex,c,x}=f,pair=store.pair(c.id,x.id);
  const root=store.updatePeer(x.id,{owner:'nxbridge',state:'busy'}),endpoint=store.endpoint(root.id)!;
  const registerChild=(id:string,parent:Peer)=>store.register(registration('codex',id,{
    kind:'subagent',parentId:parent.sessionId!,state:'busy',endpoint:{...endpoint,epoch:id},
  }));
  const child=registerChild('child',root);

  const other=store.register(registration('codex','other-root',{state:'busy'}));
  store.updatePeer(other.id,{owner:'nxbridge'});
  store.pair(store.register(registration('claude','other-claude')).id,other.id);
  const foreign=registerChild('other-child',other);
  assert.equal(child.rootPeerId,root.id);
  assert.equal(foreign.rootPeerId,other.id);
  const original=store.accept(pair,c,'旧任务正文不得重放','original');
  store.transition(original.id,'contextObserved','原生历史已确认');
  const before=store.messages();

  const threads=[root,child,other,foreign].map(peer=>({
    id:peer.sessionId!,parentThreadId:peer.parentId,cwd:peer.cwd,
    turn:{id:peer.kind==='subagent'?childTurn:peer.sessionId+'-turn',status:'inProgress'},
  }));
  const item={id:'progress',type:'agentMessage',text:'部分工作已经完成'};
  for(const {id,turn} of threads){
    broker.health.read(endpoint.address,{id,status:{type:'active'},turns:[{...turn,items:[item]}]});
    broker.health.observe(endpoint.address,{method:'error',params:{
      threadId:id,turnId:turn.id,willRetry:true,error:{message:'HTTP 503 Service Unavailable. Reconnecting... 3/100'},
    }});
  }
  t.mock.timers.tick(RECENT_PROGRESS_MS+1);
  assert.equal(broker.managedRecovery.get(root.id),undefined);
  assert.equal(broker.managedRecovery.get(child.id),undefined);

  const target=threads.find(thread=>thread.id===child.sessionId)!;
  function nextTurn(){
    target.turn={id:'successor',status:'inProgress'};
    broker.health.observe(endpoint.address,{method:'turn/started',params:{threadId:target.id,turn:{...target.turn}}});
  }
  const hooks:{beforeInterrupt?:()=>void;afterInterrupt?:()=>void}={};
  const writes:RpcMessage[]=[];
  let idleRead=false,interruptedRead=false;
  function respond(message:RpcMessage){
    const {method,params}=message;
    if(method==='thread/loaded/list')return{data:threads.map(thread=>thread.id)};
    if(method==='turn/interrupt'||method==='turn/start')writes.push(message);
    const thread=threads.find(row=>row.id===params.threadId);
    assert.ok(thread,'请求必须指向已登记线程');
    const {id,parentThreadId,cwd,turn}=thread;
    if(method==='thread/read'){
      assert.equal(params.includeTurns,false);
      const type=turn.status==='inProgress'?'active':'idle';
      if(thread===target&&type==='idle')idleRead=true;
      return{thread:{id,parentThreadId,cwd,status:{type}}};
    }
    if(method==='thread/turns/list'){
      if(thread===target&&turn.status==='interrupted')interruptedRead=true;
      return{data:[{...turn,items:[]}]};
    }
    if(method==='thread/items/list'){
      assert.equal(params.turnId,turn.id);
      assert.ok(params.limit>0&&params.limit<=16);
      return{data:[{turnId:turn.id,item}]};
    }
    if(method==='turn/interrupt'){
      assert.equal(params.turnId,turn.id);
      turn.status='interrupted';
      hooks.afterInterrupt?.();
      return{};
    }
    assert.equal(method,'turn/start');
    assert.ok(idleRead&&interruptedRead,'确认目标线程空闲且原轮已中断后才能继续');
    thread.turn={id:'continued',status:'inProgress'};
    return{turn:{...thread.turn}};
  }
  const rpc:RpcClient=new RpcClient(message=>rpc.receive({id:message.id,result:respond(message)}),()=>{});
  const request=rpc.request.bind(rpc);
  t.mock.method(rpc,'request',(...args:Parameters<typeof rpc.request>)=>{

    if(args[0]==='turn/interrupt')hooks.beforeInterrupt?.();
    return request(...args);
  });
  t.mock.method(codex,'connect',async(address:string)=>{assert.equal(address,endpoint.address);return rpc;});

  const partner=(threadId?:string)=>broker.dispatch('partner.recover',{
    actor:{host:c.host,memberId:c.id,sessionId:c.sessionId!,callId:threadId?'recover':'preview'},target_member_id:root.id,
    ...(threadId?{action:'recover_turn',thread_id:threadId,turn_id:childTurn,reason:'子代理持续收到 503'}:{action:'preview'}),
  });
  const cli=()=>broker.dispatch('codex.recover',{peer_id:child.id,turn_id:childTurn,request_id:'recover-child'});
  function checkWrites(...methods:string[]){
    assert.deepEqual(writes.map(({method,params})=>[method,params.threadId]),methods.map(method=>[method,target.id]));
    if(writes.length)assert.deepEqual(writes[0]!.params,{threadId:target.id,turnId:childTurn});
    assert.deepEqual(store.messages(),before);
    assert.deepEqual(codex.injected,[]);
    assert.deepEqual(codex.woken,[]);
    assert.deepEqual(codex.delivered,[]);
  }
  return{...f,root,child,other,foreign,endpoint,target,hooks,nextTurn,partner,cli,writes,checkWrites};
}

function checkFacts(value:unknown,f:ReturnType<typeof setup>,turnId:string){
  const {codex_turns:rows}=value as {codex_turns:{thread_id:string}[]};
  assert.deepEqual(rows.map(row=>row.thread_id).sort(),[f.root.sessionId,f.child.sessionId].sort());
  assert.partialDeepStrictEqual(rows.find(row=>row.thread_id===f.child.sessionId),{
    kind:'subagent',peer_id:f.child.id,turn_id:turnId,
  });
  return rows;
}

test('恢复巡检不解码同址的历史端点，仍按当前父链隔离共享进程的子线程',t=>{
  const {store,root,other,child,foreign,endpoint}=setup(t);
  for(const daemon of [false,true]){
    for(const member of [root,other,child,foreign]){
      const ep=store.endpoint(member.id)!;
      if(daemon)store.saveEndpoint({...ep,mode:'embedded',configHome:process.cwd(),
        daemon:{address:ep.address,rootSessionId:member.parentId??member.sessionId!}});
      store.saveEndpoint({...store.endpoint(member.id)!,epoch:'old',active:false});
    }
    const decode=t.mock.method(store as unknown as {decode(kind:string,id:string):unknown},'decode');
    const routes=activeTurnRoutes(store);
    assert.equal(routes.get(endpoint.address)?.length,4);
    for(const [parent,worker] of [[root,child],[other,foreign]] as const)
      assert.deepEqual(turnFamily(store,parent,undefined,routes).map(t=>t.peer.id),[parent.id,worker.id]);
    assert.equal(decode.mock.calls.some(({arguments:[kind,id]})=>kind==='endpoint'&&id.endsWith(':old')),false);
    decode.mock.restore();
  }
});

for(const source of ['CLI','搭档'])test(source+' 在无事故时只中断指定 Codex 子代理的重试轮次，并在该线程继续一次',async t=>{
  const f=setup(t);
  if(source==='CLI'){
    const preview=await f.broker.dispatch('codex.recover',{target_member_id:f.child.id,preview:true});
    assert.partialDeepStrictEqual(preview,{peer_id:f.child.id,session_id:f.child.sessionId,health:{state:'networkRetrying',turnId:childTurn},
      recoveryCommand:'nxbridge recover codex --member '+f.child.id+' --turn '+childTurn});
  }else{
    const rows=checkFacts(await f.partner(),f,childTurn);
    for(const row of rows)assert.partialDeepStrictEqual(row,{action:'recover_turn',health:{state:'networkRetrying'}});
  }
  f.checkWrites();
  const result=await(source==='CLI'?f.cli():f.partner(f.target.id));
  assert.partialDeepStrictEqual(result,{recovered:true,state:'submitted',peer_id:f.child.id,session_id:f.child.sessionId,turn_id:childTurn});
  f.checkWrites('turn/interrupt','turn/start');
  const {input}=f.writes[1]!.params;
  assert.equal(input.length,1);
  assert.equal(input[0].type,'text');
  assert.match(input[0].text,/child-turn/);
  assert.doesNotMatch(input[0].text,/旧任务正文不得重放/);
  assert.equal(f.broker.health.get(f.endpoint.address,f.root.sessionId!)?.state,'networkRetrying');
});

test('配对预览列出本根下的子线程，指定子轮次时预检定位到同一子线程',async t=>{
  const f=setup(t),pair=f.store.pairFor(f.root.id)!;
  const preview=(turn_id?:string)=>f.broker.dispatch('codex.recover',{pair_id:pair.id,preview:true,turn_id});
  const value=await preview() as {codex_turns:{thread_id:string}[]};
  assert.deepEqual(value.codex_turns.map(r=>r.thread_id),[f.target.id]);
  assert.partialDeepStrictEqual(await preview(childTurn),{peer_id:f.child.id,session_id:f.target.id});
  await assert.rejects(f.broker.dispatch('codex.recover',{peer_id:f.child.id,turn_id:childTurn,expected_pair_id:'old'}),{code:'session_changed'});
  f.checkWrites();
});

test('搭档不能借用同一原生进程中另一根会话的子线程，返回事实仍限制在原配对内',async t=>{
  const f=setup(t),result=await f.partner(f.foreign.sessionId!);
  assert.partialDeepStrictEqual(result,{recoveryBlocked:'turn_changed'});
  checkFacts(result,f,childTurn);
  f.checkWrites();
});

test('预览后子线程换轮，搭档得到新事实，CLI 明确拒绝原轮次',async t=>{
  const f=setup(t);
  checkFacts(await f.partner(),f,childTurn);
  f.nextTurn();
  const stale=await f.partner(f.target.id);
  assert.partialDeepStrictEqual(stale,{recoveryBlocked:'turn_changed'});
  checkFacts(stale,f,'successor');
  await assert.rejects(f.cli(),{code:'turn_changed'});
  f.checkWrites();
});

test('登记未变但原生父线程已变，拒绝中断移到另一根会话的子代理',async t=>{
  const f=setup(t);
  checkFacts(await f.partner(),f,childTurn);
  f.target.parentThreadId=f.other.sessionId;
  await assert.rejects(f.cli(),{code:'session_changed'});
  f.checkWrites();
});

for(const change of ['父链','进程代次'])test('中断写入前改变子线程'+change+'，同一地址的旧许可失效',async t=>{
  const f=setup(t);
  let attempts=0;
  f.hooks.beforeInterrupt=()=>{
    attempts++;
    if(change==='父链')f.store.updatePeer(f.child.id,{parentId:f.other.sessionId,rootPeerId:f.other.id});
    else f.store.saveEndpoint({...f.store.endpoint(f.child.id)!,procStart:'next-generation'});
  };
  await assert.rejects(f.cli(),{code:'session_changed'});
  assert.equal(attempts,1);
  f.checkWrites();
});

test('中断回执到达时子代理已有新轮，停止恢复且不追加输入',async t=>{
  const f=setup(t);
  f.hooks.afterInterrupt=f.nextTurn;
  const result=await f.cli();
  assert.partialDeepStrictEqual(result,{recovered:false,state:'stopped'});
  assert.equal(f.target.turn.id,'successor');
  f.checkWrites('turn/interrupt');
});
