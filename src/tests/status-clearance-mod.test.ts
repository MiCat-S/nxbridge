import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {modelTraces} from './support/model-traces.js';
import {harness} from './support/mod-harness.js';

const {ReceiptHealth,NoticeFault,StatusPoll,localStatus}=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/local-status.js')).href);
type State={bar:string;notice:number;receipt:string;outstanding:number};
const status={self:{state:'ready'},paired:true,partner:{state:'ready'},status_bar:{}};
const ids:Record<string,number>={denyA:1,denyB:2,submitA:1,submitB:2};
const jumps:Record<string,number>={ms:1,tick:15000,ten:600000};
for(const [name,frames] of modelTraces<State>('statusClearance')){
  if(!frames.some(f=>['denyA','denyB','lostReceipt','hostUpdate','statusDown'].includes(f.event)))continue;
  test('Claude 回执、通知和本地状态回放 '+name,()=>{
    let health=new ReceiptHealth(),poll=new StatusPoll(),failure=new NoticeFault();
    let now=1000,legacy=false,local='',info='',user='';
    let check:ReturnType<typeof poll.start>,monitor:typeof failure.current,submitting:typeof failure.current;
    const retries=new Map<string,{entry:object;fault:number}>();
    function reload(previous:boolean){
      const active=Array.from(health.active as Set<{kind:string}>),saved=health.snapshot();
      health.retired=true;
      health=new ReceiptHealth();health.restore(saved);
      for(const row of active)health.begin(row.kind);
      poll=new StatusPoll();failure=new NoticeFault();legacy=previous;
    }
    for(const [i,{event,state}] of frames.entries()){
      const why=name+' '+i+' '+event;
      now+=jumps[event]??0;
      switch(event){
        case'legacyMod':case'reload':reload(event==='legacyMod');break;
        case'context':case'switch':
          health.retired=true;health=new ReceiptHealth();failure=new NoticeFault();poll=new StatusPoll();info=user=local='';break;
        case'leave':case'promote':case'rejoin':case'endpoint':case'binding':
          health.rebind(event==='binding');retries.clear();
          if(!legacy)failure=new NoticeFault();break;
        case'lostReceipt':for(let n=0;n<3;n++)health.failed({});break;
        case'hostUpdate':health.failed({code:'host_update_unverified'});break;
        case'inFlight':case'terminal':case'prompt':case'permission':health.begin(event);break;
        case'observeQueue':health.queue([{}],now);break;
        case'receiptExpired':health.expire(now);break;
        case'retryFirst':case'retryLast':{
          const entry=Array.from(health.active as Set<object>).at(event==='retryFirst'?0:-1);
          if(entry)retries.set(event,{entry,fault:health.fault});break;
        }
        case'retryOk':case'retryLastOk':{
          const slot=event==='retryOk'?'retryFirst':'retryLast',retry=retries.get(slot);
          if(retry){health.finish(retry.entry,retry.fault===health.fault);retries.delete(slot);}
          break;
        }
        case'checkStatus':check=poll.start(health);break;
        case'statusOk':case'statusDown':

          if(!legacy)poll.settle(check,event==='statusOk'?status:undefined);
          break;
        case'denyA':case'denyB':failure.fail(ids[event],'notice',true);break;
        case'monitor':monitor=failure.current;break;
        case'incomplete':case'monitorDown':failure.reconcile(monitor,event==='incomplete'?{}:undefined);break;
        case'resolved':case'stillPending':

          failure.reconcile(legacy&&monitor?.denied?undefined:monitor,event==='resolved'?[]:[{id:monitor?.id}]);break;
        case'sendingNotice':submitting=failure.current;break;
        case'submitA':case'submitB':failure.submitted(submitting,ids[event]);break;
        case'contextFault':case'off':local=event;break;
        case'info':info=event;break;
        case'user':user=event;break;
      }
      const bar=localStatus({off:local==='off'?local:undefined,user:user||undefined,context:local||undefined,
        receipt:health.text&&'receipt',notice:failure.current,unreachable:poll.strikes>=2?'unreachable':undefined,info:info||undefined});
      assert.equal(bar??'',state.bar,why);
      assert.equal(failure.current?.id??0,state.notice,why);
      assert.equal(health.cause==='receipts'?'transport':health.cause??'',state.receipt,why);
      assert.equal(health.outstanding,state.outstanding,why);
    }
  });
}

test('空闲状态时钟只凭完整状态清除回执故障，宿主升级跨加载保留到窗口变化',async()=>{
  for(const code of ['receipt_unavailable','host_update_unverified']){
    const store=new Map<string,unknown>();
    const mod=await harness({store});
    await mod.run('session.start',{});
    mod.error('observe',{code});
    for(let n=1;n<=3;n++)await mod.run('session.receive',{origin:{kind:'peer'},text:'[nxbridge message_id=aaaa-000'+n+']消息'},async(e:unknown)=>e);
    const notice=code==='receipt_unavailable'?/回执连续失败/:/重新打开本窗口/;
    assert.match(mod.statuses.at(-1)!,notice);
    for(const incomplete of [{},{paired:false}]){
      mod.response('status',incomplete);await mod.tick('status');
      assert.match(mod.statuses.at(-1)!,notice);
    }
    const next=await harness({store});await next.run('session.start',{});
    next.response('status',status);await next.tick('status');
    if(code==='receipt_unavailable')assert.equal(next.statuses.at(-1),undefined);
    else assert.match(next.statuses.at(-1)!,notice);
    next.session('changed');await next.tick('status');assert.equal(next.statuses.at(-1),undefined);
  }
});
