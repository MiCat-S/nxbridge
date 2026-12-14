import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setImmediate as turn} from 'node:timers/promises';
import {createHmac} from 'node:crypto';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {harness} from './support/mod-harness.js';
import {modelTraces} from './support/model-traces.js';

const hooks=(name:string)=>import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks',name+'.js')).href);
const envelope=(sessionId:string,lease=1,value:object={paired:false})=>
  ({context:{sessionId,binding:{key:'test-window',epoch:String(lease)}},value});
type Frame={gen:number;lease:number;life:string;started:boolean;published:boolean;facts:string;task:string;fromGen:number;fromLease:number};

async function missedStart(sessionId:string){
  const h=await harness();
  h.session(sessionId);
  h.response('env',{no_proxy:'*'});
  h.response('control-open',{credential:{id:'a'.repeat(64),secret:'b'.repeat(64)}});
  h.response('settings',{flag:{crossSessionInbound:'accept',effortLevel:'medium'}});
  h.response('session-model','model');
  h.response('tool-check',{decision:'allow'});
  h.error('context-start',{code:'timeout',uncertain:true});
  await h.run('session.start',{});
  h.error('context-start',undefined);
  return h;
}


for(const [name,frames] of modelTraces<Frame>('claudeModStart'))test('Claude 启动登记轨迹 '+name,async()=>{
  const sid=(gen:number)=>name+'-'+gen,h=await missedStart(sid(1)),control=await hooks('mod-control');
  let pending:{task:string;release:(result:unknown)=>void;lose:()=>void}|undefined,work:Promise<void>|undefined;
  function pause(task:string){
    assert.equal(pending,undefined);
    return new Promise<any>((resolve,reject)=>{pending={task,release:resolve,lose:()=>reject(Error('回执丢失'))};});
  }
  h.response('status',()=>control.isOff()?{disabled:true,code:'member_disabled'}:pause('status'));
  h.response('register',()=>pause('write'));
  h.$.tool.check=()=>pause('read');
  let writes=0,previous=frames[0]!.state;
  for(const {event,state} of frames){
    const before=await control.captureContext(h.$);
    if(event==='tick')work=h.tick('status');
    else if(event==='monitor')await h.tick('monitor');
    else if(event==='switch')h.session(sid(state.gen));
    else if(event==='start'){
      h.response('context-start',envelope(sid(state.gen),1,{registered:true,owner:'nxbridge'}));
      work=h.run('session.start',{});
    }else if(event==='end'){
      await h.run('session.end',{reason:'clear'});
      h.response('status',envelope(before.sessionId));
    }
    else if(event==='rebind')Object.assign(before,envelope(before.sessionId,2).context);
    else if(event==='off'||event==='on')control.markOff(event==='off');
    else if(event!=='init'){
      const callback=pending;
      pending=undefined;
      assert.ok(callback,event);
      const source=sid(previous.fromGen),lease=previous.fromLease||1;
      if(event==='loss')callback.lose();
      else if(event==='status')callback.release(envelope(source,lease));
      else if(event==='readOnly')callback.release({paired:false});
      else if(event==='foreign')callback.release(envelope(source,3-lease,{registered:true,owner:'user'}));
      else if(event==='read'||event==='partial')callback.release(event==='read'?{decision:'allow'}:{});
      else if(event==='ack')callback.release(envelope(source,lease,{registered:true,owner:'nxbridge',capabilities:{formation:true,room:true}}));
      else assert.fail(event);
    }
    await turn();
    const context=await control.captureContext(h.$);
    assert.equal(pending?.task??'',state.task,event);
    if(!state.task)await work;
    assert.equal(context.sessionId,sid(state.gen));
    assert.equal(Number(context.binding?.epoch??0),state.lease,event);
    assert.equal(control.isOff(),state.life==='off');
    assert.deepEqual(control.contextPublication(context),{started:state.started,published:state.published},event);
    assert.equal(control.userOwnedContext(context),false);
    assert.equal(control.ownedProfileContext(context),state.started,event);
    const facts=context.nativeDecision&&context.nativeInbound?.policy==='accept'&&context.nativeProfile?.model==='model'
      ?'full':context.nativeInbound?'partial':'none';
    assert.equal(facts,state.facts,event);
    if(previous.task!=='write'&&state.task==='write')writes++;
    const sent=h.calls.filter(call=>call.operation==='register');
    assert.equal(sent.length,writes,event);
    if(state.task==='write'){
      const last=sent.at(-1);
      assert.equal(last.sessionId,sid(state.fromGen));
      assert.equal(last.binding.epoch,String(state.fromLease));
      assert.equal(last.room_capability,1);assert.equal(last.formation_capability,1);
    }
    previous=state;
  }
});

test('迟到的首次登记和停用前的回执都不能覆盖后继上下文',async()=>{
  const control=await hooks('mod-control'),h=await harness();
  h.session('old');
  let release!:(value:unknown)=>void;
  h.response('context-start',()=>new Promise(resolve=>{release=resolve;}));
  const start=h.run('session.start',{});
  await turn();h.session('new');const context=await control.captureContext(h.$);
  release(envelope('old',1,{registered:true,owner:'user'}));await start;
  assert.deepEqual(control.contextPublication(context),{started:false,published:false});
  h.response('status',envelope('new'));
  h.response('register',()=>new Promise(resolve=>{release=resolve;}));
  const first=h.tick('status');await turn();
  control.markOff(true);control.markOff(false);
  h.response('register',envelope('new',1,{registered:true,owner:'nxbridge'}));
  await control.refreshLaunchFacts(h.$,context,true);
  release(envelope('new',1,{registered:true,owner:'user'}));await first;
  assert.equal(control.userOwnedContext(context),false);
  assert.equal(control.ownedProfileContext(context),true);
  assert.deepEqual(control.contextPublication(context),{started:true,published:true});
  h.response('register',envelope('new',1,{registered:true}));
  await h.snapshot('register');
  assert.equal(control.ownedProfileContext(context),true);
});

test('已有绑定的只读心跳可以补报，设置读取中断后首个完整结果立即发布',async()=>{
  const h=await missedStart('read-only'),control=await hooks('mod-control'),context=await control.captureContext(h.$);
  const read=h.$.settings.read;
  h.$.settings.read=async()=>{throw Error('暂时无法读取');};
  h.response('status',{...envelope('read-only'),readTransport:{
    url:'http://127.0.0.1:20000/mod-read',id:'c'.repeat(64),secret:'d'.repeat(64),bindingEpoch:'1'}});
  h.response('register',envelope('read-only',1,{registered:true,owner:'user',capabilities:{formation:true,room:true}}));
  await h.tick('status');
  assert.equal(control.userOwnedContext(context),true);
  assert.deepEqual(control.contextPublication(context),{started:true,published:false});
  h.$.settings.read=read;
  let reads=0;
  Object.assign(h.$.clock,{now:async()=>Date.now()});
  Object.assign(h.$,{http:{fetch:async()=>{reads++;return {status:200,text:'{"paired":false}'};}}});
  await h.tick('status');await h.tick('status');
  assert.equal(reads,2);assert.equal(h.calls.filter(call=>call.operation==='status').length,1);
  assert.equal(h.calls.filter(call=>call.operation==='register').length,2);
  assert.deepEqual(control.contextPublication(context),{started:true,published:true});
  assert.equal((await hooks('formation')).formationSupport(),true);
});

test('HTTP 准备期间停用再恢复，原登记不提交也不回退进程',async()=>{
  const control=await hooks('mod-control'),read=await hooks('mod-read'),h=await missedStart('cancel');
  const credential={id:'a'.repeat(64),secret:'b'.repeat(64)},write={...credential,url:'http://127.0.0.1:20000/mod-write',bindingEpoch:'1'};

  h.session('cancel-active');
  const context=await control.captureContext(h.$);
  Object.assign(context,envelope(context.sessionId).context,{contextStart:false});
  await read.prepareRead(h.$,context,async()=>({credential}));
  read.attachRead(context,{...write,url:'http://127.0.0.1:20000/mod-read',write});
  const phases:string[]=[];
  Object.assign(h.$,{http:{fetch:async(_url:string,options:{body:string})=>{
    const {nonce,phase}=JSON.parse(options.body);
    phases.push(phase);control.markOff(true);control.markOff(false);
    const body=JSON.stringify({ready:true,ticket:'c'.repeat(64)});
    const mac=createHmac('sha256',Buffer.from(write.secret,'hex')).update([write.id,phase,nonce,200,body].join('\n')).digest('hex');
    return {status:200,text:JSON.stringify({body,mac})};
  }}});
  await control.refreshLaunchFacts(h.$,context,true);
  assert.deepEqual(phases,['prepare']);assert.equal(h.calls.some(call=>call.operation==='register'),false);
  assert.equal(control.contextPublication(context).started,false);
});

test('迟到的放行回执不能阻断或覆盖后到的明确拒绝',async()=>{
  const h=await missedStart('denial'),control=await hooks('mod-control');
  h.response('status',envelope('denial'));
  let release!:(value:unknown)=>void;
  h.response('register',()=>new Promise(resolve=>{release=resolve;}));
  const first=h.tick('status');await turn();
  h.response('tool-check',{decision:'deny'});
  h.response('register',envelope('denial',1,{registered:true,owner:'user'}));
  await h.run('classic.PreToolUse',{session_id:'denial',permission_mode:'default'});
  assert.deepEqual(h.calls.filter(call=>call.operation==='register').map(call=>call.nativeDecision.bash),['allow','deny']);
  release(envelope('denial',1,{registered:true,owner:'nxbridge'}));await first;
  const context=await control.captureContext(h.$);
  assert.equal(control.userOwnedContext(context),true);
  assert.equal(control.contextPublication(context).published,true);
  Object.assign(context,envelope('denial',2).context);
  control.unpackContext(envelope('denial',1),context);
  assert.equal(context.binding.epoch,'2');
  assert.equal(control.protocolContext(context).nativeDecision,undefined);
});
