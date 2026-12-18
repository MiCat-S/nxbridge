import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {projectStatus} from '../broker/health/status-projection.js';
import {PartnerProfileCoordination} from '../broker/profiles/coordination.js';
import {profileChangeFailure} from '../broker/profiles/partner-profile.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {claudeChildFile,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import type {EffectiveModelProfile,ProfileApplyOptions} from '../hosts/host-contract.js';
import {DeliveryError} from '../shared/errors.js';
import {atomicJson} from '../shared/files.js';
import {QUIET_MS} from '../shared/status-visibility.js';
import {Store} from '../storage/store.js';
import type {Endpoint,ModelProfile,Peer} from '../types.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

const chosen={model:'chosen',effort:'high'};

function session(t:TestContext,host:'codex'|'agy'|'claude'){
  const home=temporary(t),store=new Store(':memory:');
  t.after(()=>store.close());
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const tick=(ms:number)=>{now+=ms;};
  const issuer=store.register(registration(host==='claude'?'codex':'claude','issuer'));
  const {id}=store.register(registration(host,'target',{endpoint:{mode:host==='agy'?'agy-acp':host==='claude'?'claude-inbox':'app-server',
    epoch:'first',runtimeId:'first',address:'test',pid:process.pid,procStart:'test',configHome:home}}));
  store.updatePeer(id,{owner:'nxbridge',state:'ready',model:'old',effort:'low'});
  const room=store.rooms.create([issuer.id,id]);
  const peer=()=>store.peer(id);
  const worker=(startedAt:string)=>atomicJson(claudeChildFile(home,id),{
    version:1,peerId:id,sessionId:'target',cwd:home,configHome:home,address:'test',phase:'active',hasSession:true,
    worker:{pid:process.pid,parentPid:process.ppid,startedAt,name:'worker'},updatedAt:now,
  } satisfies ClaudeChildRecord);
  if(host==='claude'){mkdirSync(path.join(home,'run'),{recursive:true});worker('first');}
  const calls={writes:0,reads:0,subscription:undefined as object|undefined,read:():ModelProfile|undefined=>undefined,
    prepare:():void|Promise<void>=>{},tier:(_explicit:boolean):string|undefined=>undefined,
    write:(_value:ModelProfile,_options:ProfileApplyOptions):EffectiveModelProfile=>{throw new DeliveryError('timeout','设置回执丢失',true);}};
  const adapter={
    deliveryTurnSubscription:()=>calls.subscription,
    setProfile:async(_peer:Peer,_endpoint:Endpoint,value:ModelProfile,_guard:()=>void,options:ProfileApplyOptions)=>{
      await calls.prepare();
      options.beforeSubmit!();calls.writes++;
      return calls.write(value,options);
    },
    readProfile:async()=>{calls.reads++;return calls.read();},
    publishedTier:async(_peer:Peer,_endpoint:Endpoint,explicit:boolean)=>calls.tier(explicit),
  };
  const adapters={agy:adapter,codex:adapter,claude:adapter} as unknown as ConstructorParameters<typeof PartnerProfileCoordination>[0]['adapters'];
  const coordinator=()=>new PartnerProfileCoordination({store,home,config:DEFAULT_CONFIG,adapters},{
    lifecycle:()=>({enabled:true,stopped:false,restarting:false,retiring:false,preparing:false,takingOver:false}),
    permissionHeld:()=>false,beginChange:()=>()=>{},pump:async()=>{},
  });
  let service=coordinator();
  service.profiles.set(peer(),chosen,false,issuer);
  const reconnect=(epoch?:string)=>{
    const endpoint=store.endpoint(id)!;
    store.deactivate(id);store.saveEndpoint({...endpoint,epoch:epoch??endpoint.epoch});
  };
  const rejoin=(role:'issuer'|'target')=>{
    const member=role==='issuer'?issuer.id:id;
    store.rooms.leave(room.id,member);store.rooms.join(room.id,member);
  };
  const status=()=>{
    const current=peer();
    return projectStatus({room,members:[{member_id:id,address:id,host,name:current.name,state:current.state,
      owner:current.owner,enabled:true,partner_profile:service.profiles.view(current)}]});
  };
  return {calls,store,peer,tick,reconnect,rejoin,status,replace:()=>host==='claude'?worker('next'):reconnect(),
    request:(action:'set'|'get',value:ModelProfile={})=>service.command(peer(),action,value,issuer),
    evidence:()=>service.profiles.evidence(peer()),select:(value:ModelProfile)=>service.profiles.set(peer(),value,false,issuer),
    sync:()=>service.synchronize(id),intent:()=>service.profiles.intent(peer()),handoff:()=>{service=coordinator();}};
}

test('回读异常、缺报和无结果连续退避至五分钟，核实后从完成时间重新计时',async t=>{
  const {calls,sync,tick,intent,reconnect}=session(t,'codex');
  await sync();
  const pending=intent();
  assert.equal(pending?.submitting,true);
  calls.read=()=>{
    tick(1200);
    if(calls.reads%3===1)throw new DeliveryError('timeout','回读超时');
    if(calls.reads%3===2)return {model:chosen.model};
  };
  const delays=[5000,5000,10000,20000,40000,80000,160000,300000,300000];
  for(const [i,delay] of delays.entries()){
    await sync();
    assert.equal(calls.reads,i+1);
    tick(delay-1201);await sync();
    assert.equal(calls.reads,i+1);assert.deepEqual(intent(),pending);
    tick(1);
  }
  calls.read=()=>{tick(1200);return chosen;};
  await sync();assert.equal(intent()?.status,'applied');
  reconnect('next');
  tick(4999);await sync();assert.equal(calls.reads,delays.length+1);
  tick(1);await sync();assert.equal(calls.reads,delays.length+2);
  assert.equal(calls.writes,1);
});

test('同代重连丢弃在途读数，新选择和新边界可立即核实，重复保存同一端点不打断退避',async t=>{
  const {calls,sync,intent,store,peer,reconnect,select}=session(t,'codex');
  await sync();
  calls.read=()=>{reconnect();return chosen;};
  await sync();
  assert.equal(intent()?.submitting,true);assert.equal(peer().model,'old');
  calls.read=()=>undefined;
  await sync();assert.equal(calls.reads,2);
  store.saveEndpoint(store.endpoint(peer().id)!);
  await sync();assert.equal(calls.reads,2);
  select({model:'next'});await sync();assert.equal(calls.reads,3);
  select({effort:'medium'});await sync();assert.equal(calls.reads,4);
  store.setSetting('memberHookBoundary:'+peer().id,{id:'next'});
  calls.read=()=>chosen;
  await sync();assert.equal(calls.reads,5);assert.equal(calls.writes,1);
  assert.equal(intent()?.status,'applied');assert.deepEqual(intent()?.queued?.requested,{model:'next',effort:'medium'});
});

test('Codex 同端点重新订阅后立即重核，旧订阅的在途结果不再可用',async t=>{
  const {calls,sync,intent,peer}=session(t,'codex');
  await sync();await sync();await sync();
  assert.equal(calls.reads,1);
  calls.subscription={};
  calls.read=()=>{calls.subscription={};return chosen;};
  await sync();
  assert.equal(calls.reads,2);assert.equal(intent()?.status,'unknown');assert.equal(peer().model,'old');
  calls.read=()=>chosen;
  await sync();await sync();
  assert.equal(calls.reads,3);assert.equal(intent()?.status,'applied');assert.equal(calls.writes,1);
});

test('Gemini 交接沿用未知回执的首次等待，连续未决的长退避只属于原协调器',async t=>{
  const {calls,sync,intent,handoff,tick}=session(t,'agy');
  await sync();const pending=intent();
  assert.equal(pending?.status,'unknown');
  tick(2500);handoff();
  tick(2499);await sync();assert.equal(calls.reads,0);
  tick(1);await sync();assert.equal(calls.reads,1);
  tick(5000);await sync();tick(5000);await sync();
  tick(5000);await sync();assert.equal(calls.reads,3);assert.deepEqual(intent(),pending);
  handoff();calls.read=()=>chosen;
  await sync();assert.equal(calls.reads,4);assert.equal(calls.writes,1);
  assert.equal(intent()?.status,'applied');assert.equal(intent()?.unknownAt,undefined);
});

test('Gemini 首次等待期间直接重连可立即读取，不重发设置',async t=>{
  const {calls,sync,intent,reconnect}=session(t,'agy');
  await sync();
  reconnect('next');calls.read=()=>chosen;
  await sync();assert.equal(calls.reads,1);assert.equal(calls.writes,1);
  assert.equal(intent()?.status,'applied');
});

for(const host of ['codex','claude','agy'] as const)for(const outcome of ['成功','拒绝'] as const)
test(host+' 同会话换代后丢弃旧设置的'+outcome+'回执，下一次只向新一代读回',async t=>{
  const {calls,peer,intent,replace,sync,tick,status}=session(t,host);
  calls.write=value=>{

    replace();
    if(outcome==='成功')return value;
    if(host==='agy')throw Object.assign(new DeliveryError('agy_profile_unsupported','切换模型后强度选项已消失'),
      {catalogMiss:false,effectiveProfile:{model:'retired',effort:undefined}});
    throw profileChangeFailure(new DeliveryError(host==='claude'?'claude_control_rejected':'-32602','旧进程拒绝设置'),true);
  };
  tick(QUIET_MS);await sync();
  assert.equal(calls.writes,1);
  assert.equal(peer().model,'old');assert.equal(peer().effort,'low');
  assert.equal(intent()?.status,'unknown');assert.equal(intent()?.unknownAt,Date.now());
  const row=()=>status().problems.find(problem=>problem.code===(host==='agy'?'AGY_PROFILE_UNKNOWN':'profile_unknown'));
  tick(QUIET_MS-1);assert.equal(row()?.quiet,true);
  tick(1);assert.equal(row()?.quiet,false);
  calls.read=()=>chosen;
  await sync();await sync();
  assert.equal(calls.reads,1);assert.equal(calls.writes,1);
  assert.equal(intent()?.status,'applied');assert.equal(peer().model,chosen.model);assert.equal(row(),undefined);
});

test('同一端点在准备期间重连，旧连接不能写出，新连接可提交一次',async t=>{
  const {calls,sync,reconnect,intent}=session(t,'codex');
  calls.prepare=()=>reconnect();calls.write=value=>value;
  await sync();
  assert.equal(calls.writes,0);assert.equal(intent()?.submitting,undefined);
  calls.prepare=()=>{};
  await sync();await sync();
  assert.equal(calls.writes,1);assert.equal(calls.reads,0);assert.equal(intent()?.status,'applied');
});

test('Codex 档位补读期间同一端点重连，查询不保存旧回报，巡检仍可补全新档位',async t=>{
  const {calls,request,sync,reconnect,peer,intent}=session(t,'codex');
  calls.write=value=>({...value,serviceTier:null});
  await request('set',{serviceTier:'fast'});
  const queries:boolean[]=[];
  calls.tier=explicit=>{
    queries.push(explicit);
    if(explicit){reconnect();return 'default';}
    return 'priority';
  };
  await request('get');
  assert.equal(peer().serviceTier,null);assert.equal(intent()?.tier?.saved,undefined);
  await sync();
  assert.deepEqual(queries,[true,false]);assert.equal(calls.writes,1);
  assert.equal(peer().serviceTier,'priority');assert.equal(intent()?.tier?.saved,'priority');
});

for(const host of ['codex','agy'] as const)for(const role of ['issuer','target'] as const)
test(host+' 提交前'+(role==='issuer'?'发起者':'目标')+'离房重入，确定未发送的凭据不阻挡新选择',async t=>{
  const {calls,request,sync,peer,intent,evidence,rejoin}=session(t,host);
  let detached=false;
  calls.prepare=()=>{
    rejoin(role);
    detached=evidence()?.submitting===true;

    if(host==='agy')throw Object.assign(new DeliveryError('agy_profile_unverified','设置目录不全',true),
      {phase:'prepare',catalogMiss:true});
  };
  await sync();
  assert.ok(detached);assert.equal(evidence(),undefined);
  assert.equal(calls.writes,0);assert.equal(peer().model,'old');
  calls.prepare=()=>{};calls.write=value=>value;
  const next={model:'next',effort:'medium'};
  await request('set',next);await sync();
  assert.deepEqual(intent()?.requested,next);assert.equal(intent()?.status,'applied');
  assert.equal(peer().model,next.model);assert.equal(calls.reads,0);assert.equal(calls.writes,1);
});

test('Claude 工作进程明确在原生写入前拒绝时，发起者离房不遗留提交凭据',async t=>{
  const {calls,sync,rejoin,evidence,request,intent}=session(t,'claude');
  calls.write=()=>{
    rejoin('issuer');
    assert.ok(evidence()?.attemptId);
    throw profileChangeFailure(new DeliveryError('session_busy','工作进程忙碌'),false);
  };
  await sync();assert.equal(evidence(),undefined);
  calls.write=value=>value;
  await request('set',{model:'next'});await sync();
  assert.equal(calls.reads,0);assert.equal(calls.writes,2);assert.equal(intent()?.status,'applied');
});

test('Gemini 持有端明确未占号后撤权，重试前再次核验并核销原提交凭据',async t=>{
  const {calls,sync,rejoin,evidence,request,intent}=session(t,'agy');
  calls.write=(_value,options)=>{
    rejoin('issuer');
    assert.ok(evidence()?.attemptId);
    options.unsubmitted!();
    options.beforeSubmit!();
    return assert.fail('原成员资格不能再次提交');
  };
  await sync();
  assert.equal(evidence(),undefined);
  calls.write=value=>value;
  await request('set',{model:'next'});await sync();
  assert.equal(calls.reads,0);assert.equal(calls.writes,2);assert.equal(intent()?.status,'applied');
});

test('Gemini 已发送模型设置后才发现强度目录不全，离房后必须先核对原写入再应用新选择',async t=>{
  const {calls,rejoin,request,sync,tick,peer,intent,evidence}=session(t,'agy');
  calls.write=()=>{
    rejoin('issuer');
    throw Object.assign(new DeliveryError('agy_profile_unverified','强度目录不全',true),{catalogMiss:false});
  };
  await sync();
  const next={model:'next',effort:'medium'};
  calls.write=value=>value;
  await request('set',next);await sync();
  assert.deepEqual(evidence()?.requested,chosen);
  assert.equal(calls.writes,1);assert.equal(calls.reads,1);
  calls.read=()=>chosen;tick(5000);await sync();
  assert.equal(evidence(),undefined);assert.equal(calls.writes,1);
  await sync();await sync();
  assert.equal(calls.writes,2);assert.equal(peer().model,next.model);assert.equal(intent()?.status,'applied');
});

test('交接前的未发送回执不能清除同毫秒同一选择在新资格下留下的提交凭据',async t=>{
  const {calls,rejoin,handoff,sync,select,evidence}=session(t,'codex');
  let release!:()=>void;
  const waiting=new Promise<void>(resolve=>{release=resolve;});
  calls.prepare=()=>waiting;
  const previous=sync();
  let sent:ReturnType<typeof evidence>;
  try{
    rejoin('issuer');
    const old=evidence()!;
    assert.ok(old);
    handoff();calls.read=()=>({model:'old',effort:'low'});
    await sync();assert.equal(evidence(),undefined);
    select(chosen);
    calls.prepare=()=>{};
    calls.write=()=>{rejoin('issuer');throw new DeliveryError('timeout','设置回执丢失',true);};
    await sync();
    sent=evidence();
    assert.ok(sent);
    assert.equal(sent.at,old.at);assert.equal(sent.serial,old.serial);
    assert.notEqual(sent.authorization?.issuer?.membershipId,old.authorization?.issuer?.membershipId);
  }finally{release();await previous;}
  assert.equal(calls.writes,1);assert.deepEqual(evidence(),sent);
});
