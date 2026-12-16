import {randomUUID} from 'node:crypto';
import {generationFormat,probeProcesses,processAncestors,processDescendants,type ProcessIdentity} from '../process/process.js';
import {readMcpProcesses} from '../process/posix/mcp-groups.js';
import {compareWindowScope,currentWindowScope,prepareWindowScope} from '../process/window-scope.js';
import {BridgeError} from '../shared/errors.js';
import type {Host} from '../types.js';
import {cleanWindowReceipt,groupMembers,inspectWindowContainer,jobMembers,remoteWindowEvidence} from './window-container.js';
import {matchesWindowProcess,verifiedWindowProcess,windowProcess} from './window-identity.js';
import {addWindowNative,applyWindowReport,exitProcesses,sameWindowProcess,windowDecision,type ProcessState,type TakeoverWindow,type WindowClaim,type WindowContainer,
  type WindowLease,type WindowObservation,type WindowProbeOptions,type WindowProcess} from './window-evidence.js';
export {prepareWindowScope};
export type {WindowScope} from '../process/window-scope.js';
export type {TakeoverWindow,WindowClaim,WindowJob,WindowMode,WindowObservation,WindowProbeOptions,WindowProcess,WindowReport} from './window-evidence.js';

const broker=randomUUID();
export function windowLocation():Pick<TakeoverWindow,'scope'|'localBroker'>{
  const scope=currentWindowScope();
  return scope?{scope}:{localBroker:broker};
}
export function newTakeoverWindow(protocol:TakeoverWindow['protocol'],foreground?:WindowProcess):TakeoverWindow{
  return{protocol,...windowLocation(),natives:foreground?[foreground]:[],
    ...(protocol==='adopted'?{mode:foreground?'direct':'opaque'}:{}),...(foreground?{live:true}:{})};
}


export function recordedWindow(lease:WindowLease):TakeoverWindow{
  if(lease.window){

    const {window}=lease;
    const child=!window.job&&window.mode==='direct'&&window.entry&&window.natives.some(row=>!sameWindowProcess(row,window.entry));
    if(child||lease.agy?.wrapper&&window.mode&&window.mode!=='opaque')return{...window,mode:'opaque'};
    return window;
  }
  const {foreground,agy,adopted}=lease;
  const native=!!adopted||!!agy?.endpointEpoch&&!agy.job;
  return{protocol:adopted?'adopted':agy?.gated?'gated':'legacy',legacy:true,
    ...(native?{}:{entry:foreground}),natives:native&&foreground?[foreground]:[],
    mode:adopted&&foreground?'direct':'opaque',job:agy?.job,group:agy?.group};
}

export function windowDomain(window:Pick<TakeoverWindow,'scope'|'localBroker'|'legacy'|'previousClaudeBinding'>,current=currentWindowScope()){
  if(window.previousClaudeBinding)return'unknown';

  if(!window.scope&&(window.legacy||window.localBroker===broker))return'same';
  return compareWindowScope(window.scope,current);
}

export function cleanupWindowCompletion(home:string,lease:WindowLease):void{
  const {window}=lease;
  if(window&&!window.scope&&!window.legacy&&window.localBroker!==broker)return;
  cleanWindowReceipt(home,lease);
}

const gateFailed=()=>new BridgeError('window_gate_failed','无法核验本次接管的独立启动进程和所属容器，未放行窗口。');


export async function claimWindow(lease:WindowLease,claim:WindowClaim):Promise<TakeoverWindow>{
  const window=recordedWindow(lease),{controller}=lease,{foreground,windows_job:job}=claim;
  if(window.protocol!=='gated'||window.notStarted||window.entry||window.natives.length||!controller||controller.pid===foreground.pid)
    throw new BridgeError('foreground_active','此次接管尚未准备好或已经登记了入口。');
  await prepareWindowScope();
  if(windowDomain(window)!=='same')throw gateFailed();
  const chain=await processAncestors(foreground.pid,3,3000),leader=chain[0];
  if(!leader||!matchesWindowProcess(foreground,leader)||!chain.slice(1).some(identity=>matchesWindowProcess(controller,identity)))throw gateFailed();
  const entry=claim.window_mode?windowProcess(leader):{pid:foreground.pid,procStart:foreground.procStart};
  const mode=lease.agy?.wrapper?'opaque':claim.window_mode??(lease.agy?.gated?'direct':'opaque');
  const saved:TakeoverWindow={...window,entry,mode,live:true};
  try{
    if(process.platform==='win32'){
      if(!job||!(await jobMembers(job,entry)).some(identity=>matchesWindowProcess(entry,identity)))throw gateFailed();
      saved.job={name:job.name,holder:job.holder};
    }else{
      const members=await readMcpProcesses([entry.pid,controller.pid]),row=members.find(value=>matchesWindowProcess(entry,value));
      const parent=members.find(value=>matchesWindowProcess(controller,value));
      if(!row||!parent)throw gateFailed();
      if(row.group===row.pid||row.group===controller.pid&&parent.group===row.group&&row.session===parent.session)saved.group=row.group;
      else if(claim.window_mode||mode!=='direct')throw gateFailed();
    }
    if((await probeProcesses([controller,entry])).some(state=>state!=='alive'))throw gateFailed();
  }catch(error){
    if(error instanceof BridgeError&&error.code==='window_gate_failed')throw error;
    throw Object.defineProperty(gateFailed(),'cause',{value:error});
  }
  return saved;
}


export async function registerWindow(lease:WindowLease,host:Host,native:WindowProcess):Promise<TakeoverWindow|undefined>{
  const window=recordedWindow(lease),{entry,job}=window,root=entry??(window.protocol==='legacy'?lease.controller:undefined);
  if(window.protocol==='adopted'||window.notStarted||!root&&!window.natives.length)return;
  await prepareWindowScope();
  if(windowDomain(window)!=='same')return;
  try{
    const chain=await processAncestors(native.pid,16,3000);
    if(!matchesWindowProcess(native,chain[0]))return;
    const known=window.natives.some(row=>matchesWindowProcess(row,chain[0]));
    const ancestor=chain.some(row=>matchesWindowProcess(root,row));
    if(!known&&!ancestor){
      const rows=job&&entry?await jobMembers(job,entry):await groupMembers(window,lease.controller,native);
      if(!rows.some(row=>matchesWindowProcess(native,row)))return;
    }
    const verified=await verifiedWindowProcess(lease,host,native,true);
    if(!verified)return;
    let next=addWindowNative(window,verified);
    if(!job&&entry&&process.platform!=='win32'){
      const {group,mode}=window,controller=lease.controller;
      const opaque=mode==='opaque'&&window.protocol==='gated'&&!window.legacy&&entry.generationFormat===generationFormat;

      if(opaque||!known&&!sameWindowProcess(verified,entry)){
        const rows=await readMcpProcesses([native.pid,...(controller?[controller.pid]:[]),entry.pid]);
        const row=rows.find(value=>matchesWindowProcess(verified,value));
        if(!row)return;
        if(mode==='direct'||!group||row.group!==group)next={...next,mode:'opaque',lostAnchor:true};
        else if(opaque&&!window.lostAnchor&&next.natives.length===1){
          const anchor=group===controller?.pid?controller:group===entry.pid?entry:undefined;
          const linked=rows.some(value=>matchesWindowProcess(controller,value))&&
            rows.some(value=>value.group===group&&value.session===row.session&&matchesWindowProcess(anchor,value));
          next=linked?{...next,registeredInGroup:true}:{...next,lostAnchor:true};
        }
      }
    }
    return{...next,live:true};
  }catch{return;}
}

function background(lease:WindowLease):WindowProcess|undefined{
  const endpoint=lease.adopted?.endpoint??lease.endpoint,record=endpoint?.native??endpoint;
  if(record?.pid&&record.procStart)return{pid:record.pid,procStart:record.procStart,generationFormat:record.generationFormat};
}


export async function sampleWindowProcesses(rows:(WindowProcess|undefined)[],probe:typeof probeProcesses){
  const states=new Map<WindowProcess,ProcessState>(),local:WindowProcess[]=[];
  const current=currentWindowScope();
  for(const row of rows){
    if(!row||states.has(row))continue;
    const scope=row.scope||row.localBroker?windowDomain(row,current):'same';
    states.set(row,scope==='reboot'?'dead':'unknown');
    if(scope==='same'&&(!row.generationFormat||row.generationFormat===generationFormat))local.push(row);
  }
  if(local.length)try{
    const observed=await probe(local);
    for(const [index,row] of local.entries())states.set(row,observed[index]??'unknown');
  }catch{                    }
  return(row:WindowProcess|undefined):ProcessState=>row?states.get(row)??'unknown':'none';
}

async function discover(lease:WindowLease,window:TakeoverWindow,host:Host,verify:typeof verifiedWindowProcess,children?:ProcessIdentity[]):Promise<WindowProcess[]>{
  const {entry,job}=window;
  if(!entry)return[];
  try{
    let rows:ProcessIdentity[]=[];
    if(job)rows=await jobMembers(job,entry);
    else if(window.group)rows=children??await groupMembers(window,lease.controller);
    else if(window.legacy&&process.platform!=='win32')rows=await processDescendants({pid:entry.pid,startedAt:entry.procStart});
    const candidates=rows.filter(row=>row.pid!==entry.pid&&
      (!row.image||/(?:^|[\\/])(?:node(?:js)?|codex|claude|agy|[0-9]+\.[0-9]+\.[0-9]+)(?:[.-][^\\/]*)?$/i.test(row.image)));
    const results=await Promise.all(candidates.map(row=>verify(lease,host,windowProcess(row))));
    return results.filter((row):row is WindowProcess=>!!row);
  }catch{return[];}
}

export async function observeWindow(lease:WindowLease,host:Host,{home,others=[],report,probe=probeProcesses,verify=verifiedWindowProcess}:WindowProbeOptions):Promise<WindowObservation>{
  await prepareWindowScope();
  let window=recordedWindow(lease);
  const scope=windowDomain(window),{entry,job,protocol}=window,{controller}=lease;
  const claimed=!!entry||!!lease.agy?.endpointEpoch;
  if(scope!=='same'&&scope!=='reboot'){

    const decision=windowDecision({local:false,previous:false,protocol,claimed,noSpawn:false,unavailable:!!window.localBroker&&!window.scope,
      controller:controller?'unknown':'none',entry:entry?'unknown':'none',natives:exitProcesses(window).map(()=>'unknown'),
      others:others.map(()=>'unknown'),backend:'unknown',
      box:{kind:job?'job':window.mode??'opaque',inspection:'unknown',holder:job?'unknown':'none'}});
    return{...decision,reason:scope==='unknown'?'missing':scope,
      ...(window.previousClaudeBinding?{window}:window.group&&!window.lostAnchor?{window:{...window,lostAnchor:true}}:{})};
  }
  const previous=scope==='reboot',backend=background(lease);
  const holder=job&&{pid:job.holder.pid,procStart:job.holder.startedAt,generationFormat:'win-filetime' as const};
  const original=exitProcesses(window);
  const state=await sampleWindowProcesses([...others,backend,...(previous?[]:[entry,controller,holder,...original])],probe);
  const applied=applyWindowReport(window,controller,report,state(controller),state(entry));
  window=applied.window;
  const allDead=window.mode==='opaque'&&state(entry)==='dead'&&original.every(row=>state(row)==='dead');
  const box:WindowContainer=previous?{kind:window.mode??'opaque',inspection:'unknown',holder:'dead'}:
    await inspectWindowContainer(home,lease.id,window,state(holder),allDead&&state(controller)==='alive'?controller:undefined);

  const drainedGroup=allDead&&box.registeredInGroup&&box.inspection==='empty'&&state(controller)!=='unknown';
  if(window.group&&!window.lostAnchor&&!drainedGroup&&(state(controller)!=='alive'||box.inspection!=='busy'||
    window.group===entry?.pid&&state(entry)!=='alive'))
    window={...window,lostAnchor:true};
  let native:WindowProcess|undefined;
  if(!previous){

    const remote=box.inspection==='busy'?await remoteWindowEvidence(lease,window,host,home):undefined;
    window=remote?.window??window;

    for(const candidate of [...window.natives].reverse().concat(entry?[entry]:[])){
      if(state(candidate)!=='alive')continue;
      const known=window.natives.some(row=>sameWindowProcess(row,candidate));

      if(protocol==='gated'&&window.mode==='opaque'&&sameWindowProcess(candidate,entry)&&!known)continue;
      const bound=protocol==='adopted'||lease.kind==='child'&&sameWindowProcess(candidate,lease.foreground)&&known;
      native=await verify(lease,host,candidate,bound);
      if(native)break;
    }
    if(!native&&(box.inspection==='busy'||window.legacy&&state(entry)==='alive')){
      const matches=await discover(lease,window,host,verify,remote?.children);
      for(const row of matches)window=addWindowNative(window,row);

      if(matches.length&&box.kind==='direct'){
        window={...window,mode:'opaque',lostAnchor:true};box.kind='opaque';
      }
      if(matches.length===1)native=matches[0];
    }
  }
  const natives=exitProcesses(window).map(value=>original.includes(value)?state(value):'alive' as const);
  const decision=windowDecision({local:true,previous,protocol,claimed,noSpawn:applied.noSpawn,
    currentGate:!!entry?.generationFormat&&!window.legacy,controller:previous?'dead':state(controller),entry:state(entry),natives,others:others.map(state),backend:state(backend),box,native});
  const live=decision.verdict==='active'||state(controller)==='alive'||box.holder==='alive'||box.inspection==='busy';
  if(live!==!!window.live)window={...window,live:live?true:undefined};
  return{...decision,window,reason:window.legacy||protocol==='legacy'?'legacy':box.kind==='opaque'?'opaque':'missing'};
}
