import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import {writeFileSync} from 'node:fs';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {TurnEndCoordinator} from '../broker/turn-end.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {temporary} from './support/temporary.js';
import {modelTraces} from './support/model-traces.js';
import {fixture} from './support/broker-fixture.js';

interface Frame {guard:string;route:boolean;checking:boolean;bar:string}
const tick:Record<string,number>={ms:1,before:299999,five:300000,day:86400000};
for(const [name,frames] of modelTraces<Frame>('statusClearance')){
  const initial=frames[0]!.event;
  if(!['app-server','child-pair'].includes(initial))continue;
  test('完成补证直接回放 '+name,async t=>{
    t.mock.timers.enable({apis:['Date'],now:1000000});
    const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id);
    const [bg,fg]=initial==='app-server'?[x,c]:[c,x];
    store.updatePeer(bg.id,{owner:'nxbridge',state:'ready'});
    store.updatePeer(fg.id,{owner:'user',state:'ready'});
    const peer=()=>store.peer(bg.id),front=store.endpoint(fg.id)!;
    const key='turnEndFact:'+bg.id,limit='completionWakeBudget:'+fg.id;
    const file=path.join(temporary(t),'turn.jsonl');
    let generation=0,turn=1,ceiling=4,serial=0;
    const coordinator=()=>new TurnEndCoordinator(store,new DeliveryHealth(store),{
      source:()=>file,owned:()=>true,stats:()=>undefined,gate:()=>undefined,
    },()=>ceiling);
    let guard=coordinator(),reading:Promise<unknown>|undefined;
    const checks=()=>(guard as unknown as {startupChecks:Map<string,{work?:Promise<void>;turn:string;pair:string;session:string;nextCheck:number}>}).startupChecks;
    const fact=()=>store.setting<{turnId:string;observed?:string;scope:string}>(key);
    const events=frames.map(frame=>frame.event);
    for(const [i,{event,state}] of frames.entries()){
      const why=name+' '+i+' '+event;
      if(tick[event])t.mock.timers.tick(tick[event]!);
      switch(event){
        case'complete':case'reported':
          guard.complete(peer(),{turnId:String(turn),completedAt:Date.now(),
            stats:{startedAt:Date.now(),covered:true,actions:1,workTools:event==='reported'?1:0}});
          break;
        case'observed':{
          const value=fact()!;
          store.setSetting(key,{...value,observed:value.turnId});break;
        }
        case'mismatch':{
          const value=fact();if(value)store.setSetting(key,{...value,scope:'prior'});break;
        }
        case'limited':ceiling=0;break;
        case'budgetUnknown':store.setSetting(limit,{version:99});break;
        case'budgetRestored':ceiling=4;store.setSetting(limit,null);break;
        case'noRole':store.deactivate(fg.id,front.epoch);break;
        case'role':store.saveEndpoint(front);break;
        case'endpoint':case'binding':{
          const current=store.endpoint(bg.id)!;
          if(event==='endpoint')store.deactivate(bg.id,current.epoch);
          store.saveEndpoint({...current,[event==='binding'?'bindingEpoch':'epoch']:'next'+(++serial)});break;
        }
        case'handoff':case'restart':{
          const epoch=++generation;guard=coordinator();guard.recoverAtStartup(()=>generation===epoch);break;
        }
        case'oldCheck':checks().set(bg.id,{turn:String(turn),pair:pair.id,session:peer().sessionId!,nextCheck:0});break;
        case'start':guard.native(peer(),{state:'running',turnId:String(++turn)});break;
        case'scan':{
          if(guard.status(peer()).state==='running')break;

          const at=Date.now(),row=(type:string,payload:object)=>JSON.stringify({type,timestamp:new Date(at).toISOString(),payload});
          writeFileSync(file,events[i+1]==='scanFailed'?'':[
            row('session_meta',{id:peer().sessionId}),row('event_msg',{type:'task_started',turn_id:String(turn)}),
            row('event_msg',{type:'task_complete',turn_id:String(turn)}),
          ].join('\n')+'\n','utf8');
          const scan=guard.scan(peer());
          reading=checks().get(bg.id)?.work??scan;break;
        }
        case'verified':case'scanFailed':await reading;reading=undefined;break;
      }
      if(!tick[event]&&!['oldCheck','scan','status','ping'].includes(event))guard.refresh(pair);
      const current=guard.status(peer()),routes=guard.startupStatus();
      const projection=projectStatus({room:{...pair,kind:'pair'},startupRoutes:routes,members:[
        {...peer(),member_id:bg.id,address:bg.host,enabled:true,completion_guard:current},
      ]});
      const shown=projection.problems.filter(row=>!row.quiet&&row.code?.startsWith('completion_'));
      assert.ok(shown.length<=1,why);
      const row=shown[0];
      const value=!row?'':row.code==='completion_limited'?'limited':routes.length?'completion_pending':current.state;
      assert.equal(value,state.guard,why);
      assert.equal(!!routes.length,state.route,why);
      if(event!=='oldCheck')assert.equal(checks().has(bg.id),state.checking,why);
      assert.equal(projection.status_bar.user?'user':projection.status_bar.info?'info':'',state.bar,why);
      if(current.state==='completed'||current.state==='not_applicable')assert.equal(current.user_text,undefined,why);
      for(const route of routes)assert.match(route.status_text.zh,/消息照常/,why);
    }
    await reading;
  });
}
