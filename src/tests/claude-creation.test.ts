import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,realpathSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {ClaudeAdapter} from '../hosts/claude/adapter.js';
import {acquireHostControl} from '../hosts/host-control.js';
import {corroborateCreation,inventoryState} from '../hosts/claude/creation-evidence.js';
import {beginNativeLaunch,bindNativeLaunch,failNativeLaunch,forgetNativeOwnership,nativeCreationAbsent,nativeCreationHold,
  nativeOwnership,saveNativeOwnership,saveNativeReceipt,submitNativeLaunch,type NativeOwnership} from '../process/owned-native.js';
import type {ProcessIdentity} from '../process/process.js';
import type {OwnedProcessRecord,recordOwnedProcess} from '../process/owned-processes.js';
import {BridgeError} from '../shared/errors.js';
import {hostControlFailure} from '../shared/host-control-error.js';
import {atomicJson} from '../shared/files.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {Store} from '../storage/store.js';
import {temporary} from './support/temporary.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {fixture,lifecycle} from './support/broker-fixture.js';

test('官方后台按会话状态区分空闲输入框、运行中和待确认，兼容旧清单',()=>{
  assert.equal(inventoryState({state:'blocked',status:'idle'}),'ready');
  assert.equal(inventoryState({state:'blocked',status:'busy'}),'busy');
  assert.equal(inventoryState({state:'working',status:'waiting'}),'needsHuman');
  assert.equal(inventoryState({status:'idle',waitingFor:'permission prompt'}),'needsHuman');
  assert.equal(inventoryState({state:'blocked'}),'needsHuman');
  assert.equal(inventoryState({state:'working'}),'busy');
  assert.equal(inventoryState({}),'unknown');
});

function setup(t:TestContext){
  const home=temporary(t),store=new Store(':memory:'),peer=store.placeholder('claude',home);
  const read=()=>nativeOwnership(home,peer.id,{includePreviousBoot:true})!;
  t.after(()=>{const value=read();if(value)forgetNativeOwnership(value);store.close();});
  const options={guard:()=>{},reservation:randomUUID(),executable:path.join(home,'claude')};
  const start=(expected?:NativeOwnership)=>beginNativeLaunch(home,peer,home,{...options,expected});
  return{home,peer,read,start,store};
}

const A='abc00001',B='abc00002';

test('Claude 启动仍在控制队列时封存，释放旧预约后迟到的提交不能改写新代',async t=>{
  const {home,peer,read,start}=setup(t),adapter=new ClaudeAdapter(DEFAULT_CONFIG,home);
  const prepared=await start(),command=prepared.executable!,unlock=await acquireHostControl(command);
  const native=adapter as unknown as {submitLaunch(...args:unknown[]):Promise<NativeOwnership>};
  const launch={host:'claude',explicitExecutable:true,executable:{command,prefix:[]},env:{},cwd:home,configHome:home};
  const pending=assert.rejects(native.submitLaunch(peer,prepared,launch,['--bg'],()=>assert.fail('不得启动'),
    {resumeBackground:true}),{code:'handoff_sealed'});
  let next:NativeOwnership;
  try{
    await new Promise<void>(done=>setImmediate(done));
    assert.equal(adapter.handoffPending,false);assert.equal(read().submission?.stage,'prepared');
    adapter.close();
    const absent=read();assert.equal(absent.submission?.stage,'absent');assert.ok(nativeCreationAbsent(absent));
    next=await start(absent);
  }finally{unlock();await pending;}
  assert.equal(read().id,next.id);assert.equal(read().submission?.stage,'prepared');
});

const failure=(stdout='',extra:object={})=>hostControlFailure('claude',[],{code:1,stdout,...extra});
function evidence(intent:NativeOwnership){
  const sessionId=randomUUID(),address=intent.submission!.inbox!.address;
  const processAt=(pid:number):ProcessIdentity=>({pid,parentPid:pid-1,startedAt:String(pid),procStart:String(pid),image:intent.executable,name:'claude'});
  const chain=[processAt(103),processAt(102),processAt(101)];
  const record={pid:103,cwd:intent.submission!.cwd,sessionId,unwatched:true,procStart:'103',kind:'bg',messagingSocketPath:address};
  const agent={id:A,sessionId,pid:103,kind:'background',status:'idle',state:''};
  const list={agents:[agent],supervisor:chain[2]!};

  const records:OwnedProcessRecord[]=[];
  const remember:typeof recordOwnedProcess=async(home,input,beforeRecord)=>{
    beforeRecord?.();
    const value={...input,home,id:randomUUID(),version:1 as const,createdAt:Date.now()};
    records.push(value);return value;
  };
  const source={
    boot:async()=>intent.submission!.inbox!.boot,chain:async()=>chain,args:async()=>['claude','--bg-pty-host'],
    socket:()=>'1/2',session:()=>record,assertSupervisor:()=>{},record:remember,
  };
  return{source,record,chain,agent,list,records};
}

type Snapshot={attempt:number;phase:string;possible:number;handle:string;authority:boolean;retained:boolean;late:boolean;scan:boolean;worker:boolean;inbox:boolean;unknown:boolean};

for(const [name,frames] of modelTraces<Snapshot>('claudeCreation'))test('Claude 失联创建回放 '+name,async t=>{
  const {read,start,store,peer}=setup(t);
  const sender=store.register(registration('codex','origin')),room=store.rooms.create([sender.id,peer.id]);
  const message=store.rooms.accept({roomId:room.id,senderId:sender.id,callId:'消息',body:'待投递',
    expectedRevision:room.revision,addressees:[{peerId:peer.id,replyRequired:false}]}).deliveries[0]!;
  let now=Date.now(),worker=true,authority=true,possible=0;
  t.mock.method(Date,'now',()=>now);
  let current=await start(),previous:NativeOwnership|undefined;
  const guard=()=>{if(!authority)throw new BridgeError('retirement_authority_changed','预约已撤回');};
  let scan:{finish:(valid:boolean)=>Promise<void>}|undefined;
  const interrupt=async()=>{await scan?.finish(false);scan=undefined;};
  for(const {event,state} of frames){
    const point=name+' '+event;
    switch(event){
      case'init':break;
      case'retry':
        if(authority&&!worker&&nativeCreationAbsent(read())&&!nativeCreationHold(read())){
          previous=current;current=await start(read());worker=true;
        }
        break;
      case'oldSubmit':assert.throws(()=>submitNativeLaunch(previous!,previous!.executable!),{code:'process_record_changed'});break;
      case'oldReceipt':assert.throws(()=>saveNativeReceipt(previous!,A),{code:'process_record_changed'});break;
      case'oldFailure':assert.equal(failNativeLaunch(previous!,failure(),true),false);break;
      case'oldScan':assert.equal(await corroborateCreation(previous!,guard,async()=>assert.fail()),undefined);break;
      case'submit':case'noInbox':
        if(worker&&authority){
          current=submitNativeLaunch(current,current.executable!,event==='noInbox'?undefined:{address:'address-'+current.id,boot:current.bootId??'boot'});
          possible++;
        }
        break;
      case'preflightError':case'neverSpawned':
        if(worker&&authority&&failNativeLaunch(current,failure(),true)){if(event==='neverSpawned')possible--;worker=false;}
        break;
      case'restart':await interrupt();current=read();worker=false;break;
      case'deadline':now+=300_000;worker=false;break;
      case'launcherExit':case'nonzero':case'timeout':case'ambiguousReceipt':
        failNativeLaunch(current,failure(event==='ambiguousReceipt'?'backgrounded · '+A+'\nbackgrounded · '+B:'',{killed:event==='timeout'}));
        await interrupt();worker=false;break;
      case'emptyList':case'nameOnly':case'changed':await interrupt();worker=false;break;
      case'unknownDelivery':assert.ok(store.rooms.claim(message,'old'));store.rooms.recoverRoomDeliveries();break;
      case'receipt':case'otherReceipt':case'timeoutReceipt':
        if(event!=='receipt')failNativeLaunch(current,failure('backgrounded · '+(event==='otherReceipt'?B:A)+'\n',{killed:event==='timeoutReceipt'}));
        else if(!state.retained)assert.throws(()=>saveNativeReceipt(current,A),{code:'process_record_changed'});
        else saveNativeReceipt(current,A);
        worker=false;break;
      case'bind':
        if(read().handle){
          const bind=bindNativeLaunch(read(),{kind:'background',id:read().handle,sessionId:randomUUID()},undefined,undefined,guard);
          if(authority)await bind;
          else await assert.rejects(bind,{code:'retirement_authority_changed'});
        }
        break;
      case'scan':{
        if(!read().submission?.inbox){
          assert.equal(await corroborateCreation(read(),guard,async()=>assert.fail('缺少本次专用地址，不读取清单')),undefined);
          break;
        }
        const {source,list}=evidence(read());
        let ready!:()=>void,release!:(valid:boolean)=>void,calls=0;
        const blocked=new Promise<void>(resolve=>{ready=resolve;});
        const resume=new Promise<boolean>(resolve=>{release=resolve;});
        const work=corroborateCreation(read(),guard,async()=>{
          if(!calls++)return list;
          ready();return await resume?list:{...list,agents:[]};
        },source);
        await blocked;
        scan={finish:async valid=>{
          release(valid);
          if(!authority&&valid)await assert.rejects(work,{code:'retirement_authority_changed'});
          else assert.equal(!!await work,valid,point);
        }};
        worker=false;break;
      }
      case'confirm':await scan?.finish(true);scan=undefined;break;
      case'takeover':case'detach':case'replaced':
        authority=false;worker=false;
        if(event==='takeover')saveNativeOwnership({...read(),releasedToUser:true});
        if(event==='replaced')saveNativeOwnership({...read(),id:randomUUID()});
        break;
      default:assert.fail('轨迹有未覆盖事件 '+point);
    }
    const persisted=read();
    assert.equal(persisted.id===current.id&&!persisted.releasedToUser,state.retained,point);
    assert.equal(persisted.submission?.attempt,state.attempt,point);
    assert.equal(!!persisted.submission?.inbox,state.inbox,point);
    assert.equal(store.rooms.delivery(message)?.state,state.unknown?'unknown':'accepted',point);
    assert.equal(store.rooms.delivery(message)?.attempts,state.unknown?1:0,point);
    assert.equal(persisted.phase==='bound'?'bound':persisted.handle?'receipt':persisted.submission?.stage,state.phase,point);
    assert.equal(persisted.handle,state.handle==='A'?A:state.handle==='B'?B:undefined,point);
    assert.equal(possible,state.possible,point);assert.equal(worker,state.worker,point);
    assert.equal(authority,state.authority,point);assert.equal(!!scan&&authority,state.scan,point);
    if(authority&&!worker)assert.equal(nativeCreationHold(persisted),state.late&&state.phase==='submitted'?'unknown':
      state.attempt===2&&['prepared','absent'].includes(state.phase)?'exhausted':undefined,point);
  }
});

test('无启动回执的归属必须同时证实原生会话、专用地址、原生代次和无人接入的官方父链',async t=>{
  const {read,start}=setup(t),prepared=await start();
  const intent=submitNativeLaunch(prepared,prepared.executable!,{address:'only-this-launch',boot:prepared.bootId??'boot'});
  for(const change of ['用户接管','清单重复','前台','父链','管理器','启动代次','收件地址','文件代次','会话','工作目录','PID','PTY','终态','登记变化','同编号回执','后继启动']){
    const {source,list,record,agent,chain}=evidence(intent);
    saveNativeOwnership(intent);
    let calls=0;
    if(change==='启动代次')source.boot=async()=>'other-boot';
    const work=corroborateCreation(intent,()=>{},async()=>{
      if(!calls++)return list;
      switch(change){
        case'用户接管':record.unwatched=false;break;
        case'清单重复':list.agents.push({...agent,id:B});break;
        case'前台':agent.kind='foreground';break;
        case'父链':chain[0]!.parentPid=77;break;
        case'管理器':chain[2]!.startedAt='reused';break;
        case'收件地址':record.messagingSocketPath='foreign';break;
        case'文件代次':record.procStart='reused';break;
        case'会话':record.sessionId=randomUUID();break;
        case'工作目录':record.cwd+='/other';break;
        case'PID':record.pid=77;break;
        case'PTY':source.args=async()=>['claude'];break;
        case'终态':agent.state='done';break;
        case'登记变化':source.assertSupervisor=()=>{record.unwatched=false;};break;
        case'同编号回执':saveNativeReceipt(intent,B);break;
        case'后继启动':saveNativeOwnership({...intent,id:randomUUID()});break;
      }
      return list;
    },source);
    if(['同编号回执','后继启动'].includes(change))await assert.rejects(work,{code:'process_record_changed'});
    else assert.equal(await work,undefined,change);
    assert.equal(read().phase,'intent',change);
    assert.equal(read().handle,change==='同编号回执'?B:undefined,change);
  }
});

test('npm Claude 缺少回执时三代进程必须分别核实同一脚本，不能只核对解释器',{skip:process.platform==='win32'},async t=>{
  const {home,read,start}=setup(t),prepared=await start(),script=path.join(home,'node_modules','@anthropic-ai','claude-code','cli.js');
  mkdirSync(path.dirname(script),{recursive:true});writeFileSync(script,'');
  const intent=submitNativeLaunch(prepared,script,{address:'only-this-launch',boot:prepared.bootId??'boot'});
  for(const mismatch of [0,1,2,-1]){
    const {source,list,chain,records}=evidence(intent);
    for(const row of chain){row.name='node';row.image=process.execPath;}
    const result=await corroborateCreation(intent,()=>{},async()=>list,{...source,args:async row=>
      ['node',...(row===chain[mismatch]?['--eval']:[]),script,...(row===chain[1]?['--bg-pty-host']:[])]});
    if(mismatch>=0){
      assert.equal(result,undefined);assert.equal(records.length,0);assert.equal(read().phase,'intent');
    }else{
      assert.equal(result?.sessionId,list.agents[0]!.sessionId);assert.equal(records.length,2);
      assert.equal(read().nativeScript,realpathSync.native(script));assert.equal(read().nativeImage,process.execPath);
    }
  }
});

test('清单只有无关且已证实退出的进程可以缺少登记，核验成功后同时记下原生进程和 PTY',async t=>{
  const {read,start}=setup(t),prepared=await start();
  submitNativeLaunch(prepared,prepared.executable!,{address:'only-this-launch',boot:prepared.bootId??'boot'});
  const intent=read();
  for(const state of ['已退出','僵尸','仍在运行','复用','同一会话','同一编号','进程不明','登记不可读']){
    saveNativeOwnership(intent);
    const {source,list,record,chain,agent,records}=evidence(intent);
    const other={...agent,id:state==='同一编号'?A:B,sessionId:state==='同一会话'?agent.sessionId:randomUUID(),pid:77,state:'done'};
    list.agents.unshift(other);
    let reads=0;
    const work=corroborateCreation(intent,()=>{},async()=>list,{
      ...source,
      session:(_home,pid)=>{
        if(pid===agent.pid)return record;
        throw Object.assign(Error('旧登记'),{code:state==='登记不可读'?'EACCES':'ENOENT'});
      },
      chain:async(pid,depth)=>{
        if(pid===agent.pid)return chain;
        assert.equal(pid,other.pid);assert.equal(depth,1);
        reads++;
        if(state==='进程不明')throw new BridgeError('process_identity_unknown','不可读');
        if(state==='僵尸'||state==='仍在运行'||state==='复用'&&reads===2)return[{...chain[0]!,pid,state:state==='僵尸'?'Z':'R'}];
        return[];
      },
    });
    if(state==='已退出'||state==='僵尸'){
      assert.equal((await work)?.sessionId,agent.sessionId);
      assert.equal(reads,2);assert.equal(read().phase,'bound');
      assert.deepEqual(records.map(value=>value.identity),chain.slice(0,2));
      for(const value of records){
        assert.equal(value.role,'claude-native');assert.equal(value.peerId,intent.peerId);
        assert.equal(value.sessionId,agent.sessionId);assert.equal(value.configHome,intent.configHome);assert.equal(value.handle,A);
        assert.deepEqual(value.proof,{kind:'native-session',launchId:intent.id});
      }
    }else{
      if(state==='进程不明'||state==='登记不可读')await assert.rejects(work,{code:state==='进程不明'?'process_identity_unknown':'EACCES'});
      else assert.equal(await work,undefined,state);
      assert.equal(records.length,0);assert.deepEqual(read(),intent);
    }
  }
});

test('写入两条进程归属之间发生转交或撤权，不再登记 PTY 或返回可收信的会话',async t=>{
  const {read,start}=setup(t),prepared=await start();
  const intent=submitNativeLaunch(prepared,prepared.executable!,{address:'only-this-launch',boot:prepared.bootId??'boot'});
  for(const transfer of [true,false]){
    saveNativeOwnership(intent);
    const {source,list,records}=evidence(intent);
    let active=true;
    const guard=()=>{if(!active)throw new BridgeError('member_disabled','原成员已停用');};
    const work=corroborateCreation(intent,guard,async()=>list,{...source,record:async(...args)=>{
      if(records.length===1){
        if(transfer)saveNativeOwnership({...read(),releasedToUser:true});
        else active=false;
      }
      return source.record(...args);
    }});
    await assert.rejects(work,{code:transfer?'process_record_changed':'member_disabled'});
    assert.equal(records.length,1);
    assert.equal(read().releasedToUser,transfer?true:undefined);
  }
});

test('全新原生后台在启动器运行之前落盘提交标记，非零退出、切换后台类型和空清单都不重提',async t=>{
  const {home,peer,read}=setup(t),program=path.join(home,'claude.cjs');
  atomicJson(path.join(home,'.claude.json'),{bypassPermissionsModeAccepted:true});
  let calls=0;
  const adapter=new ClaudeAdapter({...DEFAULT_CONFIG,claudeHome:home,claudeBinary:program},home);
  t.after(()=>adapter.close());
  writeFileSync(program,`
    const args=process.argv.slice(2);
    if(args.at(-1)==='--nxbridge-capability-probe')console.error("error: unknown option '--nxbridge-capability-probe'");
    else if(!args.includes('--bg'))throw Error('只允许隔离夹具');
    process.exitCode=1;
  `,'utf8');
  adapter.list=async()=>[];
  const create=()=>adapter.create(peer,undefined,'prompting',scope=>{
    calls++;assert.equal(read().id,scope?.runtimeId);assert.equal(read().submission?.stage,'prepared');
  });
  await assert.rejects(create(),{name:'HostControlError'});
  const submitted=read();
  assert.equal(submitted.submission?.stage,'submitted');
  await assert.rejects(create(),{code:'claude_start_pending'});
  t.mock.method(adapter as any,'childMode',()=>true);
  await assert.rejects(create(),{code:'claude_start_pending'});
  assert.equal(calls,1);assert.deepEqual(read(),submitted);
});

for(const exit of [0,1])test('启动提交后离房时仅保留原生回执，不认领或绑定会话，退出码 '+exit,async t=>{
  const {home,peer,read}=setup(t),program=path.join(home,'claude.cjs');
  atomicJson(path.join(home,'.claude.json'),{bypassPermissionsModeAccepted:true});
  writeFileSync(program,`
    if(process.argv.at(-1)==='--nxbridge-capability-probe'){
      console.error("error: unknown option '--nxbridge-capability-probe'");process.exitCode=1;
    }else if(process.argv.includes('--bg')){
      console.log('backgrounded · ${A}');process.exitCode=${exit};
    }else throw Error('只允许隔离启动');
  `,'utf8');
  const adapter=new ClaudeAdapter({...DEFAULT_CONFIG,claudeBinary:program,claudeHome:home},home);
  t.after(()=>adapter.close());
  adapter.list=async()=>assert.fail('已离房不能认领后台');
  const authority={reservation:randomUUID(),guard:(id?:string)=>{
    if(id&&read().submission?.stage==='submitted')throw new BridgeError('retirement_authority_changed','原成员已离房');
  }};
  await assert.rejects(adapter.create(peer,undefined,'prompting',()=>{},authority),{code:'retirement_authority_changed'});
  const saved=read();assert.equal(saved.handle,A);assert.equal(saved.phase,'intent');
  assert.equal(saved.submission?.reservation,authority.reservation);assert.equal(saved.sessionId,undefined);
  assert.equal(saved.native,undefined);
});

test('提交前最后一次守卫丢失权限时保留原预约，重启发现未提交后只准同一预约替换一次',async t=>{
  const {home,peer,read}=setup(t),program=path.join(home,'claude.cjs');
  atomicJson(path.join(home,'.claude.json'),{bypassPermissionsModeAccepted:true});
  writeFileSync(program,`
    if(process.argv.at(-1)==='--nxbridge-capability-probe'){
      console.error("error: unknown option '--nxbridge-capability-probe'");process.exitCode=1;
    }else console.log('backgrounded · abc00001');
  `,'utf8');
  const adapter=new ClaudeAdapter({...DEFAULT_CONFIG,claudeBinary:program,claudeHome:home},home);
  t.after(()=>adapter.close());
  let active=true,attempts=0;
  const authority={reservation:randomUUID(),guard:()=>{if(!active)throw new BridgeError('member_disabled','原成员已关闭');}};
  const create=()=>adapter.create(peer,undefined,'prompting',()=>{attempts++;active=false;},authority);
  await assert.rejects(create(),{code:'member_disabled'});
  const first=read();assert.equal(first.submission?.stage,'prepared');
  active=true;await assert.rejects(create(),{code:'member_disabled'});
  const second=read();assert.notEqual(first.id,second.id);assert.equal(second.submission?.attempt,2);
  active=true;await assert.rejects(create(),{code:'claude_creation_exhausted'});
  assert.equal(attempts,2);assert.deepEqual(read(),second);
});

test('旧版 failed 没有未提交证明时既不能再次创建也不能因回收抹去旧记录',async t=>{
  const {home,peer,read}=setup(t);
  const old={...await beginNativeLaunch(home,peer,home),createdAt:Date.now()-301_000,phase:'failed' as const,failure:'启动器退出'};
  saveNativeOwnership(old);const snapshot=read();
  const adapter=new ClaudeAdapter({...DEFAULT_CONFIG,claudeHome:home,claudeBinary:process.execPath},home);
  t.after(()=>adapter.close());
  await assert.rejects(adapter.create(peer),{code:'claude_creation_no_receipt'});
  await assert.rejects(adapter.release(peer),{code:'claude_release_unresolved'});
  assert.deepEqual(read(),snapshot);
});

test('同编号异步回执不能覆盖已确认的 handle、已绑定代次或用户移交',async t=>{
  const {read,start}=setup(t),prepared=await start(),intent=submitNativeLaunch(prepared,prepared.executable!);
  const receipt=saveNativeReceipt(intent,A);
  const delayed=failure('backgrounded · '+B,{killed:true});
  for(const current of [receipt,{...receipt,phase:'bound' as const,sessionId:randomUUID()},{...intent,releasedToUser:true}]){
    saveNativeOwnership(current);const snapshot=read();
    assert.throws(()=>saveNativeReceipt(intent,B),{code:'process_record_changed'});
    assert.equal(failNativeLaunch(intent,delayed),false);
    assert.equal(failNativeLaunch(intent,failure(),true),false);
    assert.deepEqual(read(),snapshot);
  }
});

test('配对在提交点后重启，即使还没保存失败原因也继续只读核对，文件缺失不会重提',async t=>{
  const {store,broker,x,claude}=fixture(t),member=store.placeholder('claude',x.cwd);
  store.pair(member.id,x.id);
  const reservation=randomUUID(),manager=lifecycle(broker),home=broker.home;
  const prepared=await beginNativeLaunch(home,member,home,{reservation,guard:()=>{},executable:'fixture'});
  store.setSetting('ownedClaudePolicy:'+member.id,{reservation,creationRuntimeId:prepared.id,sessionId:null,inboundAccept:true});
  const submitted=submitNativeLaunch(prepared,'fixture');
  const now=Date.now()+300_000;t.mock.method(Date,'now',()=>now);
  await manager.schedulePairedRecovery(member.id,false);
  assert.equal(store.peer(member.id).launchFailure?.code,'claude_creation_no_receipt');
  forgetNativeOwnership(submitted);
  await assert.rejects(manager.prepare(store.peer(member.id)),{code:'creation_evidence_missing'});
  assert.equal(claude.created.length,0);assert.equal(claude.woken.length,0);
});
