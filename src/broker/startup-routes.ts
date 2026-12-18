import {applyStatusVisibility} from '../shared/status-visibility.js';

export const STARTUP_ROUTE_CEILING_MS=120000;
export const STARTUP_SERVING_METHODS=new Set(['ping','status','receive','messages.read','send']);
type Recovery={phase:'claiming'|'pending'|'degraded';since:number;nextCheck:number;timer?:NodeJS.Timeout};

export function startupRouteStatus<Phase extends Recovery['phase']|'subscription_pending'>(memberId:string,phase:Phase,since:number,now:number){
  const reason=phase==='subscription_pending'?'正在自动重新连接这个会话，无需操作。':
    phase==='degraded'?'核对会话记录超时，仍在后台重试。新消息照常投递，结果不明的旧投递不重发。':
    phase==='claiming'?'升级后还没恢复连接，发给它的消息先排队，恢复后自动送达。其他成员不受影响。':
    '协调器启动后正在核对这个会话的原生记录，消息先排队，核对完再送达。';
  const en=phase==='subscription_pending'?'Reconnecting this session automatically. No action needed.':
    phase==='degraded'?'Still checking native history. New messages can proceed. Unconfirmed attempts will not be replayed.':
    phase==='claiming'?'Reconnecting after upgrade. Messages queue for this member only and will be delivered on recovery.':
    'Checking native history. Messages queue for this member until the check finishes.';
  const {zh,en:english,quiet}=applyStatusVisibility({zh:reason,en},{since},now);
  const status_text=phase==='subscription_pending'&&!quiet?
    {zh:zh+'可运行 nxbridge doctor 查看诊断信息。',en:english+' You can run nxbridge doctor for diagnostics.'}:{zh,en:english};
  return{memberId,phase,since,reason,quiet,status_text};
}


export class StartupRoutes {
  private routes=new Map<string,Recovery>();
  constructor(private degraded:(memberId:string)=>void,private ceiling=STARTUP_ROUTE_CEILING_MS){}
  reserve(ids:Iterable<string>,since=Date.now()):void{
    for(const id of ids)this.routes.set(id,{phase:'claiming',since,nextCheck:0});
  }
  claiming(id:string):boolean{return this.routes.get(id)?.phase==='claiming';}
  begin(ids:Iterable<string>):void{
    for(const id of ids){
      const state=this.routes.get(id)??{phase:'pending',since:Date.now(),nextCheck:0};
      if(state.timer)continue;
      state.phase='pending';
      state.timer=setTimeout(()=>this.fail(id),this.ceiling);
      state.timer.unref();this.routes.set(id,state);
    }
  }
  get pending():boolean{for(const state of this.routes.values())if(state.phase!=='degraded')return true;return false;}
  blocked(id:string):boolean{const state=this.routes.get(id);return !!state&&state.phase!=='degraded';}
  incomplete(id:string):boolean{return this.routes.has(id);}
  claimCheck(id:string):boolean{
    const state=this.routes.get(id);if(!state)return true;
    if(state.phase==='claiming'||Date.now()<state.nextCheck)return false;
    state.nextCheck=Date.now()+5000;return true;
  }
  finish(id:string):void{const state=this.routes.get(id);if(state)clearTimeout(state.timer);this.routes.delete(id);}
  fail(id:string):void{
    const state=this.routes.get(id);if(state?.phase!=='pending')return;
    clearTimeout(state.timer);state.phase='degraded';this.degraded(id);
  }
  status(ids?:readonly string[]){
    const now=Date.now();
    return [...this.routes].filter(([id])=>!ids||ids.includes(id))
      .map(([memberId,{phase,since}])=>startupRouteStatus(memberId,phase,since,now));
  }
  close():void{for(const state of this.routes.values())clearTimeout(state.timer);this.routes.clear();}
}
