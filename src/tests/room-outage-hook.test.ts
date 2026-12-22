import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {BROKER_OUTAGE_DELAY_MS,brokerOutageState,observeBrokerReachable} from '../broker/broker-outage.js';
import {roomNoticeScope} from '../broker/health/contracts.js';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {writeHosting} from '../broker/recovery/session-hosting.js';
import {daemonRegistration} from '../hosts/codex/codex-daemon.js';
import {hook,type HookExecution} from '../integration/hooks/hook-control.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {Store} from '../storage/store.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

type Carrier='embedded'|'daemon'|'app-server';
type Connection='offline'|'online'|'localError'|'uncertain'|'internal';

function fixture(t:TestContext){
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const temp=temporaryDirectory(),home=temp.directory,store=new Store(path.join(home,'nxbridge.db'));
  t.after(async()=>{store.close();await temp.cleanup();});
  mkdirSync(path.join(home,'run'));mkdirSync(path.join(home,'sessions'));
  const room=store.rooms.create([store.register(registration('claude','partner')).id]).id;
  const monitor=t.mock.fn(async()=>({notices:[]}));
  let pid=200;
  function window(carrier:Carrier){
    const sessionId=randomUUID(),native={pid:++pid,procStart:'133705297234567890'};
    const transcriptPath=path.join(home,'sessions','rollout-2026-12-19T00-00-00-'+sessionId+'.jsonl');
    writeFileSync(transcriptPath,JSON.stringify({type:'session_meta',payload:{id:sessionId,source:'cli'}})+'\n','utf8');
    const address='unix://'+path.join(home,carrier+'.sock'),context=native.pid+':'+native.procStart+':'+transcriptPath;
    const runtime={...native,appServer:carrier!=='embedded',managedDaemon:carrier==='daemon',
      ...(carrier==='app-server'?{appServerListener:address}:{})};
    const common={configHome:home,nativeSession:{transcriptPath}};
    const peer=store.register(registration('codex',sessionId,{state:'ready',boundaryStartedAt:Date.now(),
      hookContextKey:carrier==='app-server'?undefined:context,
      endpoint:carrier==='app-server'?{...common,mode:'app-server',address,epoch:address,pid:null,procStart:null,native}:
        {...common,...native,mode:'embedded',address:carrier==='daemon'?address:'',epoch:sessionId,
          ...(carrier==='daemon'?{processKind:'app-server' as const,daemon:{address,rootSessionId:sessionId}}:{})}}));

    if(carrier==='app-server')store.setSetting('hookContext:'+context,sessionId);
    const binding=store.bindings.current(peer.id),member=store.rooms.join(room,peer.id);
    const scope=roomNoticeScope(room,member.id,peer,store.endpoint(peer.id)!.epoch,binding?.epoch);
    async function invoke(connection:Connection,extra:Record<string,unknown>={},options:Partial<HookExecution>={}){
      const input={hook_event_name:'PostToolUse',session_id:sessionId,transcript_path:transcriptPath,
        turn_id:'turn',tool_use_id:'call',tool_name:'exec_command',...extra};
      let receipt:(()=>Promise<void>)|undefined;
      const result=await hook('codex',input,ack=>{receipt=ack;},{home,configHome:home,runtime,
        startedAt:Date.now(),deadline:performance.now()+9000,
        localMonitor:connection==='online'||connection==='localError'?{store,monitor}:undefined,
        call:async<T>(method:string)=>{
          if(connection==='offline')throw new DeliveryError('ENOENT','隔离协调器未启动');
          if(method==='mcp.register'||method==='context.lookup')return{binding} as T;
          assert.equal(method,'hook');
          if(connection==='uncertain')throw new DeliveryError('timeout','请求已发出',true);
          if(connection==='internal')throw new DeliveryError('internal_error','协调器业务错误');
          if(connection==='localError')throw new DeliveryError('ENOENT','协调器内部文件缺失');
          return{hookSpecificOutput:{additionalContext:'原有上下文'}} as T;
        },...options}) as {hookSpecificOutput?:{additionalContext?:string}};
      await receipt?.();
      return result.hookSpecificOutput?.additionalContext??'';
    }
    return{peer,scope,invoke,runtime,transcriptPath};
  }
  return{home,store,room,window,monitor};
}

for(const carrier of ['embedded','daemon','app-server'] as const)
test('Codex 房间根 hook 稀疏断线只领取一次，稳定恢复保留普通通知 '+carrier,async t=>{
  const {home,store,room,window,monitor}=fixture(t),root=window(carrier),other=window('embedded');
  const health=new DeliveryHealth(store);
  assert.ok(health.enqueue(room,root.peer.id,{id:'ordinary',kind:'room:question_result',scope:root.scope,
    state:'pending',tier:3,wake:false,message:'等普通取件'}));
  await assert.rejects(root.invoke('offline'),{code:'ENOENT'});
  const since=Date.now();
  t.mock.timers.tick(BROKER_OUTAGE_DELAY_MS+1);
  assert.match(await root.invoke('offline'),/source=broker_outage notice_id=broker-outage:/);
  const outage=brokerOutageState(home);
  assert.equal(outage?.since,since);
  assert.equal(outage?.claim?.peerId,root.peer.id);
  assert.equal(outage?.claim?.state,'admitted');
  await assert.rejects(root.invoke('offline'),{code:'ENOENT'});
  observeBrokerReachable(home);
  for(let i=0;i<3;i++){t.mock.timers.tick(40000);observeBrokerReachable(home);}
  assert.equal(await other.invoke('online'),'原有上下文');
  assert.equal(await root.invoke('online',{hook_event_name:'UserPromptSubmit',source:'user',prompt:'nxbridge room'}),'原有上下文');
  assert.match(await root.invoke('online'),/原有上下文[\s\S]*source=broker_outage notice_id=broker-recovered:/);
  assert.equal(await root.invoke('online'),'原有上下文');
  assert.equal(monitor.mock.callCount(),0);
  assert.equal(health.get(room,root.peer.id,'ordinary')?.state,'pending');
});

const sessionStart={hook_event_name:'SessionStart',source:'startup'};

for(const carrier of ['embedded','daemon','app-server'] as const)
test('Codex 根 SessionStart 启动协调器受阻且尚未提交时可以离线领取 '+carrier,async t=>{
  const {home,window}=fixture(t),root=window(carrier);
  const start=(error:BridgeError)=>root.invoke('offline',sessionStart,{call:async(method,_input,options)=>{

    assert.equal(method,carrier==='app-server'?'hook':'mcp.register');
    assert.equal(options?.start,true);
    throw error;
  }});
  const since=Date.now();
  await assert.rejects(start(new DeliveryError('broker_busy','原协调器仍持有写入权')),{code:'broker_busy'});
  assert.equal(brokerOutageState(home)?.since,since);
  t.mock.timers.tick(BROKER_OUTAGE_DELAY_MS+1);
  const failed=new BridgeError('broker_start_failed','协调器未能启动');
  assert.match(await start(failed),/source=broker_outage notice_id=broker-outage:/);
  const claim=brokerOutageState(home)?.claim;
  assert.equal(claim?.peerId,root.peer.id);
  assert.equal(claim?.state,'admitted');
  await assert.rejects(start(failed),{code:failed.code});
});

test('Codex 登记已成功后，根 SessionStart 仍按本次 hook 的写入状态判定启动阻塞',async t=>{
  const {home,window}=fixture(t),root=window('embedded');
  const blocked=new BridgeError('broker_start_backoff','协调器正在启动退避');
  await assert.rejects(root.invoke('offline',sessionStart,{call:async<T>(method:string,_input:unknown,options?:{writeAhead?:()=>void})=>{
    if(method==='mcp.register'){
      assert.ok(options?.writeAhead);
      options.writeAhead();return{} as T;
    }
    assert.equal(method,'hook');
    throw blocked;
  }}),blocked);
  assert.equal(brokerOutageState(home)?.since,Date.now());
});

test('Codex 升级交接、本地协调器、结果不明、已提交或非根入口不能借启动阻塞离线领取',async t=>{
  const {home,window}=fixture(t),root=window('app-server'),embedded=window('embedded');
  const busy=new DeliveryError('broker_busy','协调器忙');
  const blocked={call:async()=>{throw busy;}};
  for(const error of [
    new BridgeError('broker_upgrade_pending','协调器正在切换版本'),
    new BridgeError('internal_error','协调器业务错误'),
    new DeliveryError(busy.code,'结果不明',true),
    Object.assign(new DeliveryError(busy.code,'已入队'),{phase:'enqueue'}),
  ]){
    const failed={call:async()=>{throw error;}};
    await assert.rejects(embedded.invoke('offline',sessionStart,failed),error);
    await assert.rejects(root.invoke('offline',sessionStart,failed),error);
  }
  for(const current of [embedded,root]){
    await assert.rejects(current.invoke('online',sessionStart,blocked),{code:busy.code});
    await assert.rejects(current.invoke('offline',sessionStart,{call:async(_method,_input,options)=>{
      assert.ok(options?.writeAhead);
      options.writeAhead();throw busy;
    }}),{code:busy.code});
  }
  await assert.rejects(embedded.invoke('offline',sessionStart,{...blocked,runtime:{...embedded.runtime,procStart:'old'}}),{code:busy.code});
  await assert.rejects(root.invoke('offline',{...sessionStart,agent_id:'child'},blocked),{code:busy.code});
  await assert.rejects(root.invoke('offline',sessionStart,{...blocked,mcp:true}),{code:busy.code});
  await assert.rejects(root.invoke('offline',{hook_event_name:'PostToolUse'},blocked),{code:busy.code});
  assert.equal(brokerOutageState(home),undefined);
});

test('只有当前用户的 Codex 根 hook 能记录房间断线，离房前的托管切换不阻挡重入后的新输入',async t=>{
  const {home,window,store,room}=fixture(t),root=window('embedded');
  await assert.rejects(root.invoke('localError'),{code:'ENOENT'});
  await assert.rejects(root.invoke('uncertain'),{code:'timeout',uncertain:true});
  await assert.rejects(root.invoke('offline',{},{call:async<T>(method:string,_input:unknown,options?:{mutation?:boolean}):Promise<T>=>{
    assert.equal(method,'mcp.register');
    throw new DeliveryError('disconnected','登记发出后断开',options?.mutation);
  }}),{code:'disconnected',uncertain:true});
  await assert.rejects(root.invoke('internal'),{code:'internal_error'});
  for(const missingFile of [true,false]){
    await assert.rejects(root.invoke('offline',{},{call:async<T>(method:string,_input:unknown,options?:{writeAhead?:()=>void})=>{
      if(method!=='hook')return{} as T;
      if(missingFile)throw Object.assign(new Error('本地文件缺失'),{code:'ENOENT',syscall:'open',path:path.join(home,'other','token')});
      options?.writeAhead?.();throw new DeliveryError('disconnected','已提交后断开');
    }}),{code:missingFile?'ENOENT':'disconnected'});
  }
  await assert.rejects(root.invoke('offline',{agent_id:'child'}),{code:'ENOENT'});
  await assert.rejects(root.invoke('offline',{},{mcp:true}),{code:'ENOENT'});
  await assert.rejects(root.invoke('offline',{},{active:()=>false}),{code:'ENOENT'});
  await assert.rejects(root.invoke('offline',{hook_event_name:'UserPromptSubmit',source:'system',prompt:'继续'}),{code:'ENOENT'});
  await assert.rejects(root.invoke('offline',{},{runtime:{...root.runtime,procStart:'old'}}),{code:'ENOENT'});
  writeHosting(store,root.peer,{background:true,phase:'adopting',reason:'holder_unknown'});
  await assert.rejects(root.invoke('offline'),{code:'ENOENT'});
  const startedAt=Date.now();
  t.mock.timers.tick(100);
  store.rooms.leave(room,root.peer.id);
  await assert.rejects(root.invoke('offline'),{code:'ENOENT'});
  store.rooms.join(room,root.peer.id);
  await assert.rejects(root.invoke('offline',{},{startedAt}),{code:'ENOENT'});
  assert.equal(brokerOutageState(home),undefined);
  await assert.rejects(root.invoke('offline',{hook_event_name:'UserPromptSubmit',source:'user',prompt:'继续'}),{code:'ENOENT'});
  assert.equal(brokerOutageState(home)?.since,Date.now());
});

test('同一 daemon 代次与线程在两个配置目录分别登记，另一目录的活动或历史端点不遮蔽当前房间',async t=>{
  const {home,window,store}=fixture(t),root=window('daemon'),otherHome=path.join(home,'other');
  mkdirSync(otherHome);
  const other=store.register(daemonRegistration({id:root.peer.sessionId!,cwd:root.peer.cwd,source:'cli',status:{type:'idle'}},
    {...root.runtime,address:store.endpoint(root.peer.id)!.address,configHome:otherHome}));
  assert.notEqual(other.id,root.peer.id);
  await assert.rejects(root.invoke('offline',{},{configHome:otherHome}),{code:'ENOENT'});
  assert.equal(brokerOutageState(home),undefined);
  await assert.rejects(root.invoke('offline'),{code:'ENOENT'});
  assert.equal(brokerOutageState(home)?.since,Date.now());
  store.deactivate(other.id);
  t.mock.timers.tick(BROKER_OUTAGE_DELAY_MS+1);
  assert.match(await root.invoke('offline'),/source=broker_outage notice_id=broker-outage:/);
  assert.equal(brokerOutageState(home)?.claim?.peerId,root.peer.id);
});

test('独立 App Server 缺少原生代次、监听地址或根日志不符时，已登记的上下文键不能单独授权',async t=>{
  const {home,window,store}=fixture(t),root=window('app-server');
  await assert.rejects(root.invoke('offline',{},{runtime:{...root.runtime,appServerListener:'unix://other'}}),{code:'ENOENT'});
  const other=path.join(home,path.basename(root.transcriptPath));
  writeFileSync(other,JSON.stringify({type:'session_meta',payload:{id:root.peer.sessionId}})+'\n','utf8');
  store.setSetting('hookContext:'+root.runtime.pid+':'+root.runtime.procStart+':'+other,root.peer.sessionId);
  await assert.rejects(root.invoke('offline',{transcript_path:other}),{code:'ENOENT'});
  const endpoint=store.endpoint(root.peer.id)!;
  store.saveEndpoint({...endpoint,native:undefined,pid:root.runtime.pid,procStart:root.runtime.procStart});
  await assert.rejects(root.invoke('offline'),{code:'ENOENT'});
  store.saveEndpoint(endpoint);
  writeFileSync(root.transcriptPath,JSON.stringify({type:'session_meta',payload:{id:root.peer.sessionId,parent_thread_id:randomUUID()}})+'\n','utf8');
  await assert.rejects(root.invoke('offline'),{code:'ENOENT'});
  assert.equal(brokerOutageState(home),undefined);
});
