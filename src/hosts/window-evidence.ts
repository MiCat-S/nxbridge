import type {GenerationFormat,probeProcesses} from '../process/process.js';
import type {verifiedWindowProcess} from './window-identity.js';
import type {WindowScope} from '../process/window-scope.js';
import type {Endpoint} from '../types.js';

export interface WindowProcess {pid:number;procStart:string;generationFormat?:GenerationFormat;scope?:WindowScope;localBroker?:string}
export interface WindowJob {name:string;holder:{pid:number;startedAt:string}}
export type WindowMode='direct'|'sync'|'opaque';
export interface WindowClaim {foreground:WindowProcess;windows_job?:WindowJob;window_mode?:WindowMode}
export interface WindowReport {controller:WindowProcess;entry?:WindowProcess;outcome:'not_started'|'waited'}
export interface TakeoverWindow {
  protocol:'gated'|'adopted'|'legacy';
  scope?:WindowScope;
  localBroker?:string;
  entry?:WindowProcess;
  natives:WindowProcess[];
  mode?:WindowMode;
  job?:WindowJob;
  group?:number;

  registeredInGroup?:true;

  remoteExit?:WindowProcess[];
  lostAnchor?:true;
  legacy?:true;

  previousClaudeBinding?:WindowProcess&{bindingEpoch:string;configHome:string};
  waited?:true;
  notStarted?:true;

  live?:true;
}
export interface WindowLease {
  id:string;
  sessionId:string;
  kind:'remote'|'child';
  handle?:string;
  endpoint?:Endpoint;
  controller?:WindowProcess;
  foreground?:WindowProcess;
  window?:TakeoverWindow;
  agy?:{gated?:true;job?:WindowJob;group?:number;wrapper?:true;endpointEpoch?:string};
  adopted?:{endpoint?:Endpoint};
}
export interface WindowProbeOptions {home:string;others?:WindowProcess[];report?:WindowReport;probe?:typeof probeProcesses;verify?:typeof verifiedWindowProcess}
export interface WindowObservation {
  window?:TakeoverWindow;
  verdict:'unknown'|'active'|'not_started'|'exited'|'reboot';
  native?:WindowProcess;
  backendDead:boolean;
  reason:'missing'|'legacy'|'distro'|'cross-machine'|'opaque';
  assertAfterMs?:number;
  missingExitProof?:true;
}

export type ProcessState='alive'|'dead'|'unknown'|'none';
export interface WindowContainer {
  kind:WindowMode|'job';
  inspection:'busy'|'empty'|'unknown';
  holder:ProcessState;
  receipt?:boolean;
  recorded?:boolean;
  registeredInGroup?:boolean;
  waited?:boolean;
}
export interface WindowEvidence {
  local:boolean;
  previous:boolean;
  protocol:TakeoverWindow['protocol'];
  claimed:boolean;
  currentGate?:boolean;
  noSpawn:boolean;
  controller:ProcessState;
  entry:ProcessState;
  natives:ProcessState[];
  others:ProcessState[];
  backend:ProcessState;
  box:WindowContainer;
  native?:WindowProcess;

  unavailable?:boolean;
}

export function sameWindowProcess(a:WindowProcess|undefined,b:WindowProcess|undefined):boolean{
  return !!a&&!!b&&a.pid===b.pid&&a.procStart===b.procStart;
}

export function addWindowNative(window:TakeoverWindow,native:WindowProcess):TakeoverWindow{
  if(window.natives.some(row=>sameWindowProcess(row,native)))return window;
  return{...window,natives:[...window.natives,native]};
}


export function exitProcesses(window:TakeoverWindow):WindowProcess[]{
  if(!window.remoteExit)return window.natives;
  return window.natives.concat(window.remoteExit.filter(row=>!window.natives.some(p=>sameWindowProcess(p,row))));
}


export function applyWindowReport(window:TakeoverWindow,controller:WindowProcess|undefined,report:WindowReport|undefined,
  controllerState:ProcessState,entryState:ProcessState):{window:TakeoverWindow;noSpawn:boolean}{
  if(window.notStarted&&!window.entry&&!window.natives.length)return{window,noSpawn:true};
  if(report&&controllerState==='alive'&&sameWindowProcess(report.controller,controller)){
    if(report.outcome==='not_started'&&!report.entry&&!window.entry&&!window.natives.length)
      return{window:{...window,notStarted:true},noSpawn:true};
    if(report.outcome==='waited'&&window.mode==='sync'&&sameWindowProcess(window.entry,report.entry)&&entryState==='dead')
      return{window:{...window,waited:true},noSpawn:false};
  }
  return{window,noSpawn:false};
}

export function windowContainerDrained({box,natives,protocol,controller,entry}:WindowEvidence):boolean{
  if(box.kind==='job')return !!box.recorded&&box.inspection!=='busy'&&
    (!!box.receipt||box.inspection==='empty'&&box.holder==='alive');
  if(natives.length>1)return false;
  if(box.kind==='direct')return true;
  if(box.kind==='opaque')return protocol==='gated'&&!!box.registeredInGroup&&box.inspection==='empty'&&
    (controller==='alive'||controller==='dead')&&entry==='dead'&&natives.length===1&&natives[0]==='dead';
  return box.kind==='sync'&&box.inspection==='empty'&&(natives.length===0?!!box.waited:natives[0]==='dead');
}


export function windowDecision(f:WindowEvidence):Pick<WindowObservation,'verdict'|'backendDead'|'native'|'assertAfterMs'|'missingExitProof'>{
  const {previous,controller,entry,natives,others,box,protocol,claimed}=f;
  const states=[entry,...natives],live=others.includes('alive')||!previous&&states.includes('alive');
  const drained=windowContainerDrained(f);
  const absent=!claimed&&protocol!=='adopted'&&(f.noSpawn||protocol==='gated'&&controller==='dead');
  const verdict:WindowObservation['verdict']=!f.local?'unknown':live?'active':others.includes('unknown')?'unknown':
    previous?'reboot':states.includes('unknown')?'unknown':
    absent&&entry==='none'&&!natives.length?'not_started':
    drained&&(claimed&&entry==='dead'||protocol==='adopted'&&natives[0]==='dead')?'exited':'unknown';
  const result:ReturnType<typeof windowDecision>={verdict,backendDead:f.local&&f.backend==='dead'};
  if(f.local&&!previous&&(claimed||protocol==='adopted')&&f.native&&states.includes('alive'))result.native=f.native;

  if(verdict!=='unknown'||others.some(state=>state==='alive'||state==='unknown'))return result;

  if(f.local&&!previous&&protocol==='gated'&&claimed&&f.currentGate&&box.kind==='opaque'&&box.inspection==='empty'&&
    (controller==='alive'||controller==='dead')&&
    entry==='dead'&&natives.every(state=>state==='dead')&&(!box.registeredInGroup||natives.length!==1))
    result.missingExitProof=true;
  if(f.local&&(controller==='alive'||box.inspection==='busy'||box.holder==='alive'))return result;
  const missingLauncher=!claimed&&protocol==='legacy'&&controller==='none';
  const noExitPath=box.kind==='opaque'&&(claimed||protocol==='adopted');
  const impossible=f.unavailable||missingLauncher||noExitPath||f.local&&(
    !claimed&&protocol==='legacy'&&controller==='dead'||
    box.kind==='job'&&box.holder==='dead'&&!drained||
    box.kind==='sync'&&controller==='dead'&&!box.waited&&!natives.length);
  result.assertAfterMs=result.missingExitProof?0:impossible?300_000:3_600_000;
  return result;
}
