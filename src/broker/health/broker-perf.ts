import {processProbeStatus} from '../../process/process.js';
import {storeWork,fileWork,readBytesByFamily} from '../../shared/workload.js';


const methods=new Set(`agy.foreground.formation agy.foreground.hook agy.foreground.mcp agy.hook.event agy.mcp.identity agy.mcp.listed
checkpoint claude.mcp.authorize claude.mcp.consume codex.connect codex.endpoint codex.foreground.end
codex.foreground.prepare codex.foreground.started codex.recover codex.recover.result codex.restart
codex.restart.accept codex.restart.accept.target codex.restart.result codex.restart.target config.human
config.human.refused config.model context.end context.lookup doctor.current events health.monitor hook hook.client
hook.client.ack hook.client.claude hook.client.mcp hook.session-end.claude hosting.adopt hosting.release
hosting.resolve hosting.status image.capture launch.capture launch.status mcp.register member.switch
member.switch.terminal message messages.pending-hint messages.read mod.context-recovery.check mod.read.open
mod.compact mod.reload.attempt mod.session-end.claude native-user.answer native-user.claim native-user.release
native-user.status native-user.unapplied observe open open.candidates open.claim open.confirm-closed open.confirmation-status open.return
pair pair.code pair.code.commit pair.inventory pair.restore pair.selection.commit pair.selection.get
pair.selection.refresh pair.selection.resolve partner.profile partner.recover pause peer.prompt peer.state
peer.turn.completed peer.turn.stop ping question.answer question.answer_user question.cancel question.cancel_turn
question.create question.get question.origin question.peer question.user question.user.submit question.wait receive
recovery.facts ref.capture ref.expand register reload resume retry room.archive room.create room.formation.cancel
room.formation.commit room.formation.form room.formation.get room.formation.origin room.formation.prepare
room.formation.refresh room.formation.release room.join room.leave room.pause room.read room.resume room.send
room.status room.topic.follow runtime.repair runtime.retire send status tip.agent tip.sync unpair window.pending`.split(/\s+/));
export function ipcOperation(method:string,raw:unknown){
  if(method!=='status')return methods.has(method)?method:'other';
  const request=raw as {actor?:unknown;model_view?:boolean;heartbeat?:boolean}|null;
  return !request?.actor?'status:global':request.model_view?'status:model_view':request.heartbeat?'status:heartbeat':'status:actor';
}

type Kind='ipc'|'patrol';
type Duration={count:number;wallMs:number;maxWallMs:number;syncCpuUs:number;syncWallMs:number};
function durations(){
  return{ipc:Object.create(null) as Record<string,Duration>,patrol:Object.create(null) as Record<string,Duration>};
}
const minuteMs=60_000,historyMinutes=15;
const micros=({user,system}:NodeJS.CpuUsage)=>user+system;

const cpuSource=typeof process.threadCpuUsage==='function'?'thread':'process';
const readCpu=cpuSource==='thread'?process.threadCpuUsage:process.cpuUsage;
function counters(){
  const {nativeQueries,nativeDurationMs}=processProbeStatus();
  return{processCpuUs:micros(process.cpuUsage()),nativeQueries,nativeDurationMs,
    store:{...storeWork},fs:{...fileWork},readBytesByFamily:{...readBytesByFamily}};
}
type Counters=ReturnType<typeof counters>;
function delta<T extends Record<string,number>>(end:T,begin:T){
  return Object.fromEntries(Object.keys(end).map(key=>[key,end[key]!-begin[key]!]));
}
function difference(end:Counters,begin:Counters){
  return{processCpuUs:end.processCpuUs-begin.processCpuUs,nativeQueries:end.nativeQueries-begin.nativeQueries,
    nativeDurationMs:end.nativeDurationMs-begin.nativeDurationMs,store:delta(end.store,begin.store),fs:delta(end.fs,begin.fs),
    readBytesByFamily:delta(end.readBytesByFamily,begin.readBytesByFamily)};
}


export class BrokerPerf {
  private readonly since=Date.now();
  private readonly start=performance.now();
  private readonly initial=counters();
  private readonly totals=durations();
  private readonly minutes:{minute:number;value:ReturnType<typeof durations>&ReturnType<typeof difference>}[]=[];
  private minuteStart=this.initial;
  private minute=0;
  private current=durations();
  private chargedCpu=0;
  private chargedWall=0;

  private rotate(now:number){
    const minute=Math.floor((now-this.start)/minuteMs);
    if(minute<=this.minute)return;
    const end=counters();
    this.minutes.push({minute:this.minute,value:{...this.current,...difference(end,this.minuteStart)}});
    while(this.minutes.length&&minute-this.minutes[0]!.minute>=historyMinutes)this.minutes.shift();
    this.minute=minute;
    this.minuteStart=end;
    this.current=durations();
  }


  measure<T>(kind:Kind,name:string,work:()=>T):T{
    const start=performance.now();
    this.rotate(start);
    if(kind==='patrol'){
      const separator=name.indexOf(':');
      if(separator>=0)name=name.slice(0,separator);
    }
    const entry=(table:Record<string,Duration>)=>table[name]??={count:0,wallMs:0,maxWallMs:0,syncCpuUs:0,syncWallMs:0};
    const all=entry(this.totals[kind]),slot=entry(this.current[kind]);
    const cpuBefore=this.chargedCpu,wallBefore=this.chargedWall,began=micros(readCpu());
    let result:T|undefined;
    try{return result=work();}
    finally{
      const cpu=Math.max(0,micros(readCpu())-began-(this.chargedCpu-cpuBefore));
      const wall=Math.max(0,performance.now()-start-(this.chargedWall-wallBefore));
      this.chargedCpu+=cpu;this.chargedWall+=wall;
      for(const row of [all,slot]){
        row.count++;row.syncCpuUs+=cpu;row.syncWallMs+=wall;
      }
      const finish=()=>{
        const elapsed=Math.max(0,performance.now()-start);
        for(const row of [all,slot]){row.wallMs+=elapsed;row.maxWallMs=Math.max(row.maxWallMs,elapsed);}
      };
      if(result instanceof Promise)void result.then(finish,finish);
      else finish();
    }
  }

  snapshot(summary=false){
    const now=performance.now();
    this.rotate(now);
    const header={since:this.since,uptimeMs:Math.max(0,now-this.start),currentMinute:this.minute,syncCpuSource:cpuSource};
    if(summary)return{...header,processCpuUs:micros(process.cpuUsage())-this.initial.processCpuUs,
      ipcCalls:count(this.totals.ipc),patrolCalls:count(this.totals.patrol),
      readBytesByFamily:delta(readBytesByFamily,this.initial.readBytesByFamily)};
    const end=counters(),totals={...this.totals,...difference(end,this.initial)};
    const minutes=this.minutes.map(({minute,value})=>({minute,...value}));
    minutes.push({minute:this.minute,...this.current,...difference(end,this.minuteStart)});
    return structuredClone({...header,processCpuUs:totals.processCpuUs,totals,minutes});
  }
}
function count(table:Record<string,Duration>){return Object.values(table).reduce((n,row)=>n+row.count,0);}
