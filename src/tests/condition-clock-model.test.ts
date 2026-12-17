import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {DeliveryOnsets,deliverySince} from '../broker/delivery/delivery-onset.js';
import type {DeliveryWait} from '../broker/delivery/delivery-guidance.js';
import type {CodexDeliveryHold} from '../broker/delivery/codex-delivery-gate.js';
import {ConditionClock,type ConditionMark} from '../broker/health/condition-clock.js';
import {MemberConditions} from '../broker/health/member-conditions.js';
import {readMcpCleanup,recordMcpCleanup} from '../broker/health/mcp-cleanup.js';
import {roomNoticeScope} from '../broker/health/contracts.js';
import {SILENCE_MS,type TurnHealth} from '../broker/health/turn-health.js';
import {StartupRoutes} from '../broker/startup-routes.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyPluginSync,type AgySyncState} from '../install/agy-plugin-sync.js';
import {clearBrokerUpgradePending,pendingBuildSince,readBrokerUpgradePending,type BrokerUpgradePending} from '../ipc/broker-upgrade.js';
import {atomicJson,readJson} from '../shared/files.js';
import {applyStatusVisibility,statusAge} from '../shared/status-visibility.js';
import {Store} from '../storage/store.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

interface Frame {since:number;stored:number;minutes:number;unit:string;amount:number;peer:number;upgrade:number;sync:number;startup:number}
type Setup=AgySyncState&{brokerUpgradePending?:BrokerUpgradePending};
const minute=60000,hour=60*minute,day=24*hour;
const durations:Record<string,number>={minute,hour,day,ms:1,before:299999,five:300000,
  almostHour:hour-1,almostDay:day-1,almostTwoDays:day*2-1};


for(const [scenario,steps] of modelTraces<Frame>('conditionClock'))
test('条件时钟对照 Quint 轨迹 '+scenario,t=>{
  t.mock.timers.enable({apis:['Date'],now:9*day});
  const home=temporary(t),file=path.join(home,'setup-state.json'),buildId='next';
  atomicJson(file,{});
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const x=store.register(registration('codex','x')),c=store.register(registration('claude','c'));
  const pair=store.pair(c.id,x.id),member=store.cooperationFor(x.id)!;
  const y=store.register(registration('codex','y'));
  store.pair(store.register(registration('claude','neighbor')).id,y.id);
  const kind=steps[0]!.event;
  let mono=0,active=false,gap=false,turn='t',native:number|undefined,progress=0;
  let wait:DeliveryWait|undefined,hold:CodexDeliveryHold|undefined;
  const open=()=>{
    const clock=new ConditionClock(store,()=>Date.now(),()=>mono);
    return{clock,conditions:new MemberConditions(store,()=>true,clock),startup:new StartupRoutes(()=>assert.fail()),
      delivery:new DeliveryOnsets(store,{enabled:()=>true,provisional:()=>gap,wait:()=>wait,hold:()=>hold,clock})};
  };
  let service=open(),callback:(()=>void)|undefined;
  const storedTurn=(id:string,slot:string)=>store.setting<{slots:Record<string,ConditionMark>}>('conditionOnset:'+id)?.slots[slot]?.since;
  const retry=():TurnHealth=>({state:'running',turnId:turn,lastProgressAt:progress,lastEventAt:Date.now(),tools:[],
    modelRequest:{state:'retrying',kind:'http',statusCode:503,at:Date.now(),source:'native-log',blocking:true}});
  const health=():TurnHealth=>{
    const base={turnId:turn,lastProgressAt:progress,lastEventAt:Date.now(),tools:[]};
    if(!active)return{...base,state:'ready'};
    if(gap)return{...base,state:'running',observedProgressAt:progress,progressEvidence:false};
    if(kind==='retry')return retry();
    if(kind==='network')return{...base,state:'networkRetrying',retry:native===undefined?undefined:{message:'重试',since:native}};
    if(kind==='tool')return{...base,state:'waitingTool',toolWait:native===undefined?undefined:{since:native}};
    return{...base,state:'silent',lastProgressAt:progress||9*day};
  };
  const commit=()=>{
    if(kind==='wait'||kind==='hold')service.delivery.changed(x.id);
    else if(kind==='integration'){
      if(!active)store.deleteSetting('codexMcpCleanup:'+x.id);
      else recordMcpCleanup(store,x,[{pid:99,procStart:'process'}]);
    }else if(kind!=='plugin'&&kind!=='upgrade')service.conditions.observe(store.peer(x.id),health(),gap);
  };
  for(const {event,state} of steps){
    const duration=durations[event];
    if(duration!==undefined){t.mock.timers.tick(duration);mono+=duration;service.clock.sample();}
    else switch(event){
      case'retry':case'network':case'tool':case'wait':case'hold':case'silent':case'integration':case'upgrade':case'plugin':
      case'doctor':case'modRead':break;
      case'peek':active=true;break;
      case'message':store.accept(pair,c,'新消息','message');break;
      case'restart':case'handoff':case'reboot':
        service.clock.save();service.startup.close();mono=0;service=open();service.conditions.restore();break;
      case'rollback':t.mock.timers.setTime(Date.now()-day);service.clock.sample();break;
      case'catchUp':t.mock.timers.setTime(service.clock.read().now);service.clock.sample();break;
      case'wallOnly':t.mock.timers.tick(minute);service.clock.sample();break;
      case'monoOnly':mono+=minute;service.clock.sample();break;
      case'begin':active=true;gap=false;commit();break;
      case'native':active=true;gap=false;native=Date.now()-minute;break;
      case'patrol':commit();break;
      case'gap':case'fresh':gap=event==='gap';commit();break;
      case'progress':
        if(kind!=='plugin'){progress=service.clock.read().now;commit();}
        break;
      case'nextTurn':turn='next';commit();break;
      case'capture':{

        const peer=store.peer(x.id);
        callback=()=>{if(kind==='network'||kind==='retry')service.conditions.observe(peer,health());};
        break;
      }
      case'callback':callback!();break;
      case'session':store.updatePeer(x.id,{sessionId:'new'});service.conditions.changed(x.id);break;
      case'binding':store.saveEndpoint({...store.endpoint(x.id)!,bindingEpoch:'new'});service.conditions.changed(x.id);break;
      case'endpoint':{
        const ep=store.endpoint(x.id)!;
        store.deactivate(x.id);store.saveEndpoint({...ep,epoch:'new'});service.conditions.changed(x.id);break;
      }
      case'takeover':store.updatePeer(x.id,{owner:'nxbridge'});service.conditions.changed(x.id);break;
      case'promote':case'leave':case'rejoin':
        service.startup.finish(x.id);
        if(kind==='plugin')break;
        if(event==='promote')store.rooms.promotePair(pair.id,store.register(registration('agy','third')).id,store.rooms.room(pair.id)!.revision);
        if(event==='leave'){store.rooms.leave(pair.id,x.id);active=false;}
        if(event==='rejoin')store.rooms.join(pair.id,x.id);
        service.conditions.changed(x.id);break;
      case'peer':service.conditions.observe(y,retry());break;
      case'dropPeer':store.unpair(store.pairFor(y.id)!.id);service.conditions.changed(y.id);break;
      case'startup':service.startup.reserve([x.id]);break;
      case'service':case'sync':{
        const setup=readJson<Setup>(file);
        if(event==='service')setup.brokerUpgradePending={buildId,createdAt:pendingBuildSince(buildId,setup.brokerUpgradePending)};
        else setup.agySync={buildId,since:pendingBuildSince(buildId,setup.agySync),installed:true};
        atomicJson(file,setup);
        if(kind==='plugin'||kind==='upgrade'){active=true;gap=false;}
        break;
      }
      case'endUpgrade':clearBrokerUpgradePending(home,buildId);break;
      case'endSync':{const setup=readJson<Setup>(file);delete setup.agySync;atomicJson(file,setup);break;}
      case'legacy':case'legacyUnknown':{
        store.accept(pair,c,'原任务','original');active=true;
        const scope=roomNoticeScope(member.id,member.membershipId,x,store.endpoint(x.id)?.epoch);
        if(kind==='hold')hold={code:'session_busy',status:'暂缓',model:'held'};
        else wait={state:'waiting_native_interaction',reason:'native_thread_state',native_status:'active',
          host:'codex',member_id:x.id,name:x.name,session_id:x.sessionId,pending:1,message:'等待'};
        const cause=hold?JSON.stringify([hold.code,null]):JSON.stringify([wait!.state,wait!.reason,wait!.native_status,null]);
        store.setSetting('deliveryOnset:'+x.id,{[kind]:{scope,cause,since:Date.now()-minute}});break;
      }
      case'fillTurn':wait!.turn_id=turn;commit();break;
      case'cause':case'again':
        if(wait)wait.state=event==='cause'?'context_changing':'waiting_native_interaction';
        else store.deleteSetting('codexMcpCleanup:'+x.id);
        commit();break;
      case'drain':case'clear':case'disable':
        for(const item of store.pending(x.id))store.transition(item.id,'contextObserved');
        active=false;wait=undefined;hold=undefined;commit();break;
      default:assert.fail(event);
    }
    const now=service.clock.read().now;
    const sync=new AgyPluginSync(home,buildId,DEFAULT_CONFIG).since??-1,upgrade=readBrokerUpgradePending(home)?.createdAt??-1;
    let stored:number|undefined,since:number|undefined;
    if(kind==='wait'||kind==='hold'){
      stored=store.setting<Record<string,ConditionMark>>('deliveryOnset:'+x.id)?.[kind]?.since;
      if(!gap&&(wait||hold))since=deliverySince(store,x,member,store.endpoint(x.id),wait?{wait}:{hold:hold!});
    }else if(kind==='integration')since=stored=readMcpCleanup(store,x)?.since;
    else if(kind==='upgrade'||kind==='plugin'){
      stored=kind==='upgrade'?upgrade:sync;
      if(!gap&&stored>=0)since=stored;
    }else{
      stored=storedTurn(x.id,kind);
      const view=service.conditions.view(store.peer(x.id),health(),gap);
      since=view[kind as keyof typeof view];
    }
    const row=applyStatusVisibility({zh:'等待',en:'Waiting'},{since,threshold:kind==='silent'?SILENCE_MS:undefined,quietWithoutSince:true},now);
    const {minutes,unit,amount}=row.quiet?{minutes:-1,unit:'',amount:0}:statusAge(now-row.since!);
    assert.deepEqual({since:since??-1,stored:stored??-1,minutes,unit,amount,peer:storedTurn(y.id,'retry')??-1,
      upgrade,sync,startup:service.startup.status()[0]?.since??-1},state,event);
  }
});
