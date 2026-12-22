import {embeddedSource} from "../shared/embedded-source.js";
import assert from 'node:assert/strict';
import {readFileSync,watch,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {agyHolderBroker,discoverAgyHolder} from '../hosts/agy/holder-process.js';
import {connectAgyHolder} from '../hosts/agy/holder-wire.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
import type {
  AgyCustodyPort,AgyCustodySnapshot,AgyNativeReplyReceipt,AgyNativeRequest,AgyPromptReceipt,AgyRuntimeEvents,
} from '../hosts/agy/contracts.js';
import {acquireBrokerOwner} from '../ipc/broker-owner.js';
import {ensureHome} from '../ipc/home.js';
import {temporarySocketDirectory} from './support/temporary.js';
import {requireIndependentWindows} from './support/windows-job.js';

const native=                                 embeddedSource("javascript", `
import {appendFileSync,watch} from 'node:fs';
import {createInterface} from 'node:readline';
const sessionId='isolated-session';
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
let turn;
if(process.env.FIXTURE_EXIT)watch(process.env.FIXTURE_EXIT,()=>process.exit(0));
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line);
  appendFileSync(process.argv[2],(method??'reply')+'\\n');
  if(method==='initialize'){
    send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{close:{}}}}});
  }else if(method==='session/new'){
    const result={sessionId,models:{currentModelId:'model-a',availableModels:[{modelId:'model-a',name:'Model A'}]}};
    if(process.argv[3]==='opening'){
      setTimeout(()=>{
        send({id,result});
        appendFileSync(process.argv[2],'opened\\n');
      },100);
    }else send({id,result});
  }else if(method==='session/prompt'){
    turn=id;
    if(params.prompt[0].text==='ask-private'){
      send({id:'native',method:'session/request_permission',params:{sessionId,toolCall:{title:'sensitive-action'},
        options:[{optionId:'yes',name:'yes',kind:'allow_once'}]}});
    }else if(params.prompt[0].text==='disconnect')process.exit(1);
    else send({id,result:{stopReason:'end_turn'}});
  }else if(method==='session/close')send({id,result:{}});
  else if(id==='native'){
    send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'private-response'}}}});
    send({id:turn,result:{stopReason:'end_turn'}});
  }
});
`);

function signal<T=void>(){
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(ok=>{resolve=ok;});
  return{promise,resolve};
}

const origin={messageId:'message',senderMemberId:'sender',senderSessionId:'prior-session'};
const decision={kind:'permission',outcome:'selected',optionId:'yes'} as const;
const disconnected={code:'agy_holder_detached'};

async function fixture(t:TestContext,events:AgyRuntimeEvents={},exitOnSignal=false){
  const temp=await temporarySocketDirectory(),home=temp.directory;
  await ensureHome(home);
  const owner=await acquireBrokerOwner(home);
  owner.update('serving');
  const script=path.join(home,'模拟原生.mjs'),log=path.join(home,'测试方法.log');
  writeFileSync(script,native,'utf8');
  const exitFile=path.join(home,'模拟退出');
  if(exitOnSignal)writeFileSync(exitFile,'wait','utf8');
  const scope={roomId:'room',memberId:'member',membershipId:'original'};
  const input={scope,intent:'create' as const,cwd:home,executable:process.execPath,prefix:[script,log],
    env:{...process.env,HOME:home,USERPROFILE:home,NXBRIDGE_HOME:home,AGY_DATA_DIR:path.join(home,'native'),
      FIXTURE_EXIT:exitOnSignal?exitFile:undefined}};
  const saved:AgyCustodySnapshot[]=[],released:string[]=[],detached:string[]=[];
  const listeners=new Set<(snapshot:AgyCustodySnapshot)=>void>();
  const custody:AgyCustodyPort={
    current:()=>true,
    save(snapshot){
      assert.doesNotMatch(JSON.stringify(snapshot),/ask-private|sensitive-action|private-response/);
      saved.push(structuredClone(snapshot));
      for(const listener of listeners)listener(snapshot);
    },
    detached:(_,generation)=>{detached.push(generation);},
    retired:(_,generation)=>{released.push(generation);},
  };
  const create=(events:AgyRuntimeEvents={})=>new AgyAdapter(home,{...events,custody});
  const adapter=create(events);
  t.after(async()=>{adapter.close();owner.release();await temp.cleanup();});
  const opened=await adapter.openOwned(input);
  adapter.activateOwned(opened.route);
  const latest=()=>saved.at(-1)!;
  const methods=()=>readFileSync(log,'utf8').trim().split('\n');
  return{adapter,opened,create,latest,methods,released,detached,listeners,input,log,exitFile};
}

test('接管中审批保持原编号和来源，未受理才重试答复，已写未确认只补回执',{timeout:60000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t),{route}=f.opened;
  const approved=signal();
  f.listeners.add(snapshot=>{if(snapshot.requests.some(row=>row.requestSeq===snapshot.ack))approved.resolve();});
  let commandId:number|undefined;
  const work=f.adapter.sendOwned(route,{origin,content:[{type:'text',text:'ask-private'}],
    beforeSubmit:id=>{commandId=id;return true;},receipt:()=>{}});
  await approved.promise;
  const original=f.latest().requests[0]!;
  assert.equal(f.latest().prompt?.id,commandId);
  f.adapter.close();
  await assert.rejects(work,disconnected);
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt']);

  const received:AgyNativeRequest[]=[];
  const next=f.create({nativeRequest:request=>{received.push(request);}});
  const prompt=signal<AgyPromptReceipt>();
  const resume={access:'control' as const,commandId,origin,
    receipt:async(value:AgyPromptReceipt)=>{if(value.state!=='submitted')prompt.resolve(value);}};
  const second=await next.reattachOwned(f.latest(),resume);
  assert.deepEqual(second?.route,route);
  assert.equal(second?.state,'waiting_user');
  assert.equal(received.length,0);
  next.activateOwned(route);
  assert.equal(received[0]?.requestKey,original.requestKey);
  assert.equal(received[0]?.receivedAt,original.receivedAt);
  assert.deepEqual(received[0]?.origin,origin);
  let replyId:number|undefined;
  await assert.rejects(next.answerNative(route,original.requestKey,{decision,beforeSubmit:id=>{
    replyId=id;next.detachOwned(route);return true;
  },receipt:()=>assert.fail('失联时不能伪造未送达或未知回执')}),disconnected);
  assert.ok(replyId);

  const thirdRequest=signal<AgyNativeRequest>(),receipts:AgyNativeReplyReceipt[]=[];
  const third=f.create({nativeRequest:request=>thirdRequest.resolve(request)});
  const replies=[{commandId:replyId,requestKey:original.requestKey,receipt:async(value:AgyNativeReplyReceipt)=>{receipts.push(value);}}];
  await third.reattachOwned(f.latest(),{...resume,replies});
  third.activateOwned(route);
  const pending=await thirdRequest.promise;
  assert.equal(pending.requestKey,original.requestKey);
  assert.deepEqual(receipts.map(value=>value.state),['not_submitted']);
  await assert.rejects(third.answerNative(route,pending.requestKey,{decision,beforeSubmit:id=>id===replyId,
    receipt:()=>{throw Error('模拟答复提交回滚');}}),disconnected);

  const ready=signal();
  const last=f.create({nativeRequest:()=>assert.fail('原生已收到答复，不得再次申请'),
    stateChanged:(_,state)=>{if(state==='ready')ready.resolve();}});
  await last.reattachOwned(f.latest(),{...resume,replies});
  last.activateOwned(route);
  assert.deepEqual(await prompt.promise,{state:'observed',stopReason:'end_turn',producedOutput:true,modelResponse:true});
  await ready.promise;
  assert.deepEqual(receipts.map(value=>value.state),['not_submitted','submitted']);
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt','reply']);
  await last.closeOwned(route);
  assert.deepEqual(f.released,[route.generation]);
});

test('只落业务认领时按持有端明确的未受理证明解锁；终态提交后丢确认不重复结算',{timeout:60000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t),{route}=f.opened;
  let commandId:number|undefined;
  await assert.rejects(f.adapter.sendOwned(route,{origin,content:[{type:'text',text:'never'}],
    beforeSubmit:id=>{commandId=id;f.adapter.detachOwned(route);return true;},
    receipt:()=>assert.fail('原协调器失联后不得再结算')}),disconnected);
  assert.ok(commandId);
  const ready=signal(),proof=signal<AgyPromptReceipt>();
  const next=f.create({stateChanged:(_,state)=>{if(state==='ready')ready.resolve();}});
  await next.reattachOwned(f.latest(),{access:'control',commandId,origin,receipt:async value=>proof.resolve(value)});
  next.activateOwned(route);
  assert.equal((await proof.promise).state,'not_submitted');
  await ready.promise;
  assert.deepEqual(f.methods(),['initialize','session/new']);
  const confirmed=signal(),seen:AgyPromptReceipt[]=[];
  f.listeners.add(current=>{
    if(!current.prompt&&seen.some(value=>value.state==='observed')){
      next.detachOwned(route);
      confirmed.resolve();
    }
  });
  const done=next.sendOwned(route,{origin,content:[{type:'text',text:'once'}],beforeSubmit:()=>true,receipt:value=>{seen.push(value);}});
  await confirmed.promise;
  await done.catch(error=>assert.equal(error.code,'agy_holder_detached'));
  const last=f.create();
  const resumed=await last.reattachOwned(f.latest(),{access:'control',receipt:async()=>assert.fail('重复结算')});
  assert.equal(resumed?.state,'ready');
  last.activateOwned(route);
  await last.closeOwned(route);
  assert.deepEqual(seen.map(value=>value.state),['submitted','observed']);
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt','session/close']);
});

test('一个成员认领挂起，另一成员照常完成投递并退役；旧认领返回不能写入', {timeout:60000}, async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t),first=f.opened.route,entered=signal(),continueClaim=signal();
  const stuck=f.adapter.sendOwned(first,{origin,content:[{type:'text',text:'delayed'}],
    beforeSubmit:async()=>{entered.resolve();await continueClaim.promise;return true;},
    receipt:()=>assert.fail('已交出的认领不得继续写入或结算')});
  await entered.promise;
  const second=await f.adapter.openOwned({...f.input,scope:{...f.input.scope,memberId:'another',membershipId:'another-session'}});
  f.adapter.activateOwned(second.route);
  const done=await f.adapter.sendOwned(second.route,{origin,content:[{type:'text',text:'not-blocked'}],
    beforeSubmit:()=>true,receipt:()=>{}});
  assert.equal(done.state,'observed');
  assert.equal(await f.adapter.retireOwned(second.route),true);
  f.adapter.detachOwned(first);
  await assert.rejects(stuck,disconnected);
  continueClaim.resolve();
  assert.deepEqual(f.methods().filter(method=>method==='session/prompt'),['session/prompt']);
  assert.deepEqual(f.released,[second.route.generation]);
});

test('原生进程主动退出保留 unknown 回执，业务提交后才释放持有端',{timeout:60000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t),{route}=f.opened,received=signal(),commit=signal(),retired=signal();
  const current=f.create({stateChanged:(_,state)=>{if(state==='offline')retired.resolve();}});
  f.adapter.detachOwned(route);
  await current.reattachOwned(f.latest(),{access:'control',receipt:async()=>{}});
  current.activateOwned(route);
  const call=current.sendOwned(route,{origin,content:[{type:'text',text:'disconnect'}],beforeSubmit:()=>true,
    receipt:async value=>{if(value.state==='unknown'){received.resolve();await commit.promise;}}});
  await received.promise;
  assert.equal(f.released.length,0);
  commit.resolve();
  assert.equal((await call).state,'unknown');
  await retired.promise;
  assert.deepEqual(f.released,[route.generation]);
});

test('创建已写、SID 尚未落盘时换租，沿原进程的真实回执恢复，绝不再建',{timeout:60000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t),scope={...f.input.scope,memberId:'opening',membershipId:'fresh'};
  const records=new AgyRuntimeRecords(f.adapter.home);
  let openingAck:number|undefined;
  const opened=signal();
  const watcher=watch(f.log,()=>{if(f.methods().includes('opened'))opened.resolve();});
  t.after(()=>watcher.close());
  f.listeners.add(snapshot=>{
    if(snapshot.scope.memberId!==scope.memberId||snapshot.sessionId||records.get(scope)?.phase!=='opening')return;
    openingAck??=snapshot.ack;
    if(snapshot.ack>openingAck)f.adapter.detachOwned(scope);
  });
  await assert.rejects(f.adapter.openOwned({...f.input,scope,prefix:[...f.input.prefix,'opening']}),disconnected);
  const snapshot=f.latest();
  assert.equal(snapshot.sessionId,undefined);
  assert.equal(records.get(scope)?.sessionId,undefined);
  await opened.promise;
  const next=f.create();
  const recovered=await next.reattachOwned(snapshot,{access:'control',receipt:async()=>assert.fail('初始化没有用户提示')});
  assert.ok(recovered);
  assert.equal(recovered.route.generation,snapshot.generation);
  assert.equal(recovered.route.sessionId,'isolated-session');

  const receipt={...recovered.route,process:records.get(scope)!.process!};
  next.restoreReceipt(receipt);
  assert.throws(()=>next.restoreReceipt({...receipt,sessionId:'other'}),{code:'agy_sid_unsaved'});
  next.activateOwned(recovered.route);
  assert.equal(records.get(scope)?.sessionId,recovered.route.sessionId);
  await next.closeOwned(recovered.route);
  await f.adapter.closeOwned(f.opened.route);
  assert.equal(f.methods().filter(value=>value==='session/new').length,2);
});

test('审批登记同步回滚不推进确认；接管重发同一申请，旧结算回调不拖住交接',{timeout:60000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t,{nativeRequest:()=>{throw Error('模拟审批业务登记失败');}}),{route}=f.opened;
  await assert.rejects(f.adapter.sendOwned(route,{origin,content:[{type:'text',text:'ask-private'}],
    beforeSubmit:()=>true,receipt:()=>{}}),disconnected);
  const snapshot=f.latest(),row=snapshot.requests[0]!;
  assert.ok(snapshot.ack<row.requestSeq);
  const approval=signal<AgyNativeRequest>(),ready=signal();
  const next=f.create({nativeRequest:approval.resolve,stateChanged:(_,state)=>{if(state==='ready')ready.resolve();}});
  await next.reattachOwned(snapshot,{access:'control',receipt:async()=>{}});
  next.activateOwned(route);
  const request=await approval.promise;
  assert.equal(request.requestKey,row.requestKey);
  assert.equal(request.receivedAt,row.receivedAt);
  await next.answerNative(route,row.requestKey,{decision,beforeSubmit:()=>true,receipt:()=>{}});
  await ready.promise;

  const blocked=signal(),release=signal();
  const work=next.sendOwned(route,{origin,content:[{type:'text',text:'commit'}],beforeSubmit:()=>true,
    receipt:value=>{if(value.state==='observed'){blocked.resolve();return release.promise;}}});
  await blocked.promise;
  next.detachOwned(route);
  await assert.rejects(work,disconnected);
  const observed=signal(),last=f.create();
  await last.reattachOwned(f.latest(),{access:'control',receipt:async value=>{
    if(value.state==='observed')observed.resolve();
  }});
  last.activateOwned(route);
  await observed.promise;
  release.resolve();
  await last.closeOwned(route);
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt','reply','session/prompt','session/close']);
});

test('仅认领的命令遇到原生退出，同代最后命令号证明未受理后才退回',{timeout:60000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t,{},true),{route}=f.opened,home=f.adapter.home;
  let commandId:number|undefined;
  await assert.rejects(f.adapter.sendOwned(route,{origin,content:[{type:'text',text:'unaccepted'}],
    beforeSubmit:id=>{commandId=id;f.adapter.detachOwned(route);return true;},receipt:()=>{}}),disconnected);
  const descriptor=await discoverAgyHolder(home,route,route.generation);
  assert.ok(descriptor);
  const observer=await connectAgyHolder({...descriptor,broker:agyHolderBroker(home),access:'evidence'});
  const exit=signal();
  observer.activate({onEvent:event=>event.kind==='exit'?exit.resolve():observer.confirm(event.seq),onDetached:()=>{}});
  writeFileSync(f.exitFile,'exit','utf8');
  await exit.promise;
  observer.detach();
  const offline=signal(),receipts:AgyPromptReceipt[]=[];
  const next=f.create({stateChanged:(_,state)=>{if(state==='offline')offline.resolve();}});
  await next.reattachOwned(f.latest(),{access:'control',commandId,origin,receipt:async value=>{receipts.push(value);}});
  next.activateOwned(route);
  await offline.promise;
  assert.deepEqual(receipts,[{state:'not_submitted',code:'agy_not_received'}]);
  assert.equal(f.methods().includes('session/prompt'),false);
  assert.deepEqual(f.released,[route.generation]);
});
