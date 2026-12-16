import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../storage/store.js';
import {DeliveryOnsets,deliverySince} from '../broker/delivery/delivery-onset.js';
import type {DeliveryWait} from '../broker/delivery/delivery-guidance.js';
import type {CodexDeliveryHold} from '../broker/delivery/codex-delivery-gate.js';
import {hostingStatus} from '../broker/recovery/session-hosting.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {roomNoticeScope} from '../broker/health/contracts.js';
import {registration} from './support/registration.js';
import {modelTraces} from './support/model-traces.js';

interface Mark {scope:number;cause:string;at:number}
interface State {now:number;scope:number;wait:string;hold:string;w:Mark;h:Mark;row:string;startup:boolean}
interface Saved {scope:string;cause:string;since:number}

for(const [scenario,steps] of modelTraces<State>('deliveryOnset'))
test('投递等待和暂缓时钟对照 Quint 轨迹 '+scenario,t=>{
  t.mock.timers.enable({apis:['Date'],now:420000000});
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const author=store.register(registration('claude','c')),peer=store.register(registration('codex','x'));
  const pair=store.pair(author.id,peer.id),member=store.cooperationFor(peer.id)!;
  store.accept(pair,author,'原任务','first');
  let startup=false,scope=1;
  let wait:DeliveryWait|undefined,hold:CodexDeliveryHold|undefined;
  const pending=(state:DeliveryWait['state']):DeliveryWait=>({member_id:peer.id,name:peer.name,host:'codex',
    session_id:peer.sessionId,message:'等待',state,pending:1});
  const blocked=(code:CodexDeliveryHold['code']):CodexDeliveryHold=>({code,status:'暂缓',model:'held'});
  const currentHold=()=>startup?blocked('startup_route_pending'):hold;
  const open=()=>new DeliveryOnsets(store,{enabled:()=>true,provisional:()=>startup,wait:()=>wait,hold:currentHold});
  let clocks=open();
  const scopes=[undefined,roomNoticeScope(member.id,member.membershipId,peer,store.endpoint(peer.id)?.epoch)];
  for(const {event,state} of steps){
    let observe=true;
    switch(event){
      case'init':case'status':case'lateCallback':observe=false;break;
      case'restart':case'handoff':clocks=open();observe=false;break;
      case'before':case'millisecond':case'fiveMinutes':
        t.mock.timers.tick(event==='before'?299999:event==='millisecond'?1:300000);observe=false;break;
      case'newScope':{
        const endpoint=store.endpoint(peer.id)!;
        store.deactivate(peer.id);
        store.saveEndpoint({...endpoint,epoch:'generation-'+(++scope)});
        scopes.push(roomNoticeScope(member.id,member.membershipId,peer,store.endpoint(peer.id)?.epoch));
        observe=false;break;
      }
      case'legacy':case'both':
        wait=pending('waiting_native_interaction');hold=blocked('session_busy');observe=event!=='legacy';break;
      case'busy':wait=pending('waiting_native_interaction');break;
      case'peekCause':case'switch':wait=pending('context_changing');observe=event!=='peekCause';break;
      case'input':case'approval':wait=pending('needs_human');break;
      case'hold':hold=blocked('session_busy');break;
      case'holdChange':hold=blocked('context_transition');break;
      case'holdDone':hold=undefined;break;
      case'waitDone':wait=undefined;break;
      case'drain':case'disable':case'leave':
        for(const item of store.pending(peer.id))store.transition(item.id,'contextObserved');
        wait=undefined;hold=undefined;break;
      case'startupGate':startup=true;break;
      case'caughtUp':startup=false;break;
      case'more':store.accept(pair,author,'补充','more');break;
      case'patrol':clocks.patrol();observe=false;break;
      default:assert.fail(event);
    }
    if(observe){
      if((wait||hold)&&!store.pendingCount(peer.id))store.accept(pair,author,'新任务','new-'+event+Date.now());
      clocks.changed(peer.id);
    }
    const saved=store.setting<{wait?:Saved;hold?:Saved}>('deliveryOnset:'+peer.id);
    const mark=(value:Saved|undefined):Mark=>value?{scope:scopes.indexOf(value.scope),at:value.since,
      cause:/waiting_native_interaction|session_busy/.test(value.cause)?'a':'b'}:{scope:0,cause:'',at:-1};
    const since=wait&&deliverySince(store,peer,member,store.endpoint(peer.id),{wait});
    const hosting=hostingStatus(store,peer,currentHold()??null);
    const status=projectStatus({members:[{member_id:peer.id,host:'codex',address:'x',name:'x',enabled:true,state:'ready',
      hosting,delivery_wait:wait&&{...wait,since}}]});
    const row=status.status_bar.user?'user':status.status_bar.info?(wait?'wait':'hold'):'';
    assert.deepEqual({now:Date.now(),scope,startup,row,w:mark(saved?.wait),h:mark(saved?.hold),
      wait:!wait?'':wait.state==='needs_human'?'user':wait.state==='waiting_native_interaction'?'a':'b',
      hold:!hold?'':hold.code==='session_busy'?'a':'b'},state,event);
  }
});
