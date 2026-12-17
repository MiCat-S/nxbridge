import assert from 'node:assert/strict';
import test from 'node:test';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {statusReason} from '../broker/health/status-order.js';
import type {TurnHealth} from '../broker/health/turn-health.js';
import {ClaudeStreamHealth} from '../hosts/claude/claude-stream.js';
import {withModelRequest,type ModelRequestStatus} from '../hosts/codex/codex-model-request.js';
import {modelTraces} from './support/model-traces.js';
import {fixture} from './support/broker-fixture.js';

type State={health:string;bar:string;diagnostic:boolean;warning:boolean};
type Projection=ReturnType<typeof projectStatus>&{partner?:{retryBudget?:{requestMaxRetries?:number;warning?:string}}};
const failure=(httpStatusCode:number)=>({codexErrorInfo:{httpConnectionFailed:{httpStatusCode}}});
const healthNames:Record<string,string>={login:'login',denied:'account',provider_retry:'retry'};
for(const [name,frames] of modelTraces<State>('statusClearance')){
  if(!['fork','provider','userWindow','newSession'].includes(name))continue;
  test('宿主模型请求、登录拒绝与预算回放 '+name,t=>{
    t.mock.timers.enable({apis:['Date'],now:1700000000000});
    const {broker,c,x,store}=fixture(t);
    const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
    const pair=store.pair(c.id,x.id);
    const {address}=store.endpoint(x.id)!;
    let request:ModelRequestStatus|undefined,turnId='',stream=new ClaudeStreamHealth();
    let phase:'ready'|'paused'|'offline'='ready';
    const observe=(method:string,data:object={})=>broker.health.observe(address,
      {method,params:{threadId:x.sessionId,turnId,...data}});
    const read=()=>broker.status({host:'claude',sessionId:c.sessionId!,callId:'status',binding:store.bindings.current(c.id)}) as Projection;
    const native=runtime.modelRequestHealth.bind(runtime);
    t.mock.method(runtime,'modelRequestHealth',(...[peer,endpoint,current,mode]:Parameters<typeof native>)=>peer.id===x.id&&request&&current?
      withModelRequest(current,request):native(peer,endpoint,current,mode));
    const actor=frames[0]!.event,claude=actor==='child'||actor==='claude-inbox';
    const child=():TurnHealth|undefined=>stream.get();
    for(const [i,{event,state}] of frames.entries()){
      const why=name+' '+i+' '+event;
      if(claude){
        switch(event){
          case'offline':case'pause':case'resume':phase=event==='pause'?'paused':event==='offline'?'offline':'ready';break;
          case'switch':case'provider':phase='ready';stream=new ClaudeStreamHealth();break;
          case'start':stream.observe({type:'system',subtype:'status',status:'requesting',uuid:why});break;
          case'authentication_failed':stream.observe({type:'result',api_error_code:event,is_error:true});break;
          case'requestSucceeded':stream.observe({type:'result',subtype:'success',is_error:false});break;
          case'terminal401':case'terminal403':stream.observe({type:'result',api_error_status:Number(event.slice(-3)),is_error:true});break;
        }
      }else{
        switch(event){
          case'fork':store.updatePeer(x.id,{kind:'fork',owner:'nxbridge'});break;
          case'legacyBudget':store.setSetting('providerRetries:'+address,{requestMaxRetries:25,warning:'重试预算过高'});break;
          case'restart':case'handoff':runtime.conditions.clock.save();runtime.conditions.restore();break;
          case'provider':store.saveEndpoint({...store.endpoint(x.id)!,address:'other'});break;
          case'start':turnId=why;request=undefined;observe('turn/started');store.updatePeer(x.id,{state:'busy'});break;
          case'end':request=undefined;observe('turn/completed',{turn:{id:turnId,status:'completed'}});break;
          case'tool401':observe('item/completed',{item:{type:'commandExecution',status:'failed',error:failure(401)}});break;
          case'noise403':observe('item/agentMessage/delta',{delta:'HTTP 403'});break;
          case'foreign401':observe('error',{threadId:'other',error:failure(401),willRetry:true});break;
          case'late403':case'old401':observe('error',{turnId:'previous',error:failure(Number(event.slice(-3))),willRetry:true});break;
          case'progress':t.mock.timers.tick(1);observe('item/agentMessage/delta',{delta:'进展'});break;
          case'terminal401':case'terminal403':
            request=undefined;observe('turn/completed',{turn:{id:turnId,status:'failed',error:failure(Number(event.slice(-3)))}});break;
          case'503':case'401':case'403':
            request={kind:event==='503'?'http':'auth',at:Date.now(),statusCode:Number(event),state:'retrying',source:'native-log'};
            runtime.refreshNoticeConditions(pair,'periodic_pump');break;
          case'before':case'ms':t.mock.timers.tick(event==='ms'?1:299999);break;
          case'takeover':broker.health.forget(address);store.updatePeer(x.id,{owner:'user'});break;
        }
      }
      const status:Projection=claude?projectStatus({members:[{member_id:c.id,name:c.name,address:'c',host:'claude',
        owner:actor==='child'?'nxbridge':'user',state:phase,enabled:true,health:child(),interactive:true,session_verified:true}]}):read();
      const shown=status.problems.find(p=>!p.quiet&&healthNames[statusReason(p)]);
      assert.equal(shown?healthNames[statusReason(shown)]:'',state.health,why);
      assert.equal(status.status_bar.user?'user':status.status_bar.info?'info':'',state.bar,why);
      assert.equal(status.partner?.retryBudget?.requestMaxRetries===25,state.diagnostic,why);
      assert.equal(!!status.partner?.retryBudget?.warning,state.warning,why);
      assert.equal(!!shown?.zh.includes('重试预算过高'),state.warning,why);
    }
  });
}
