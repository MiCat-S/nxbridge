import type { Store } from '../../storage/store.js';
import {generationFormat,probeProcesses} from '../../process/process.js';
import {BridgeError} from '../../shared/errors.js';
import {prepareWindowScope,sampleWindowProcesses,windowDomain,windowLocation,type WindowProcess} from '../takeover-window.js';
import {sameWindowProcess} from '../window-evidence.js';

export interface CodexForegroundWindow {endpoint:string;sessionId?:string;runtimeId?:string;foreground:WindowProcess}
const setting='codexForegroundWindows';
const key=(window:CodexForegroundWindow)=>JSON.stringify(window);
const sameEntry=(a:CodexForegroundWindow,b:CodexForegroundWindow)=>a.endpoint===b.endpoint&&sameWindowProcess(a.foreground,b.foreground);
const local=({foreground}:CodexForegroundWindow)=>windowDomain(foreground)==='same'&&
  (!foreground.generationFormat||foreground.generationFormat===generationFormat);
const overlaps=(left:Pick<CodexForegroundWindow,'endpoint'|'sessionId'>,right:Pick<CodexForegroundWindow,'endpoint'|'sessionId'>)=>left.endpoint===right.endpoint&&(!left.sessionId||!right.sessionId||left.sessionId===right.sessionId);

export function matchingCodexForegroundWindows(store:Store,endpoint:string,sessionId?:string,domain:'all'|'local'='all'):CodexForegroundWindow[]{
  return(store.setting<CodexForegroundWindow[]>(setting)??[]).filter(window=>overlaps(window,{endpoint,sessionId})&&(domain==='all'||local(window)));
}


export class CodexForegroundWindows {
  private checking?:Promise<void>;
  constructor(private store:Store,private onEnded:(window:CodexForegroundWindow)=>Promise<void>,private probe=probeProcesses){}
  private windows():CodexForegroundWindow[]{return this.store.setting<CodexForegroundWindow[]>(setting)??[];}
  register(window:CodexForegroundWindow):void{
    const {pid,procStart,generationFormat}=window.foreground;
    const saved={...window,foreground:{pid,procStart,generationFormat,...windowLocation()}};
    this.store.setSetting(setting,[...this.windows().filter(row=>!sameEntry(row,saved)||!local(row)),saved]);
  }
  sweep():Promise<void>{
    if(this.checking)return this.checking;
    const work=this.check(this.windows()).finally(()=>{if(this.checking===work)this.checking=undefined;});
    this.checking=work;return work;
  }
  async end(window:CodexForegroundWindow):Promise<void>{
    await this.check(this.windows(),window);
  }
  private async check(windows:CodexForegroundWindow[],report?:CodexForegroundWindow):Promise<void>{
    if(!windows.length&&!report)return;
    await prepareWindowScope();
    let only:CodexForegroundWindow|undefined;
    const unverified=()=>new BridgeError('holder_unknown','远程窗口尚未核验退出。');
    if(report){

      const matches=windows.filter(row=>sameEntry(row,report));
      if(matches.length){
        only=matches.find(row=>overlaps(row,report)&&local(row));
        if(!only)throw unverified();
      }else{only=report;windows=[...windows,report];}
    }
    const state=await sampleWindowProcesses(windows.map(row=>row.foreground),this.probe);
    const known=new Map(windows.map(window=>[key(window),state(window.foreground)]));
    if(only&&state(only.foreground)!=='dead')throw unverified();
    for(const window of windows){
      const id=key(window);if(known.get(id)!=='dead'||only&&only!==window)continue;
      const current=this.windows();

      if(window!==report&&!current.some(row=>key(row)===id))continue;
      const siblings=current.filter(other=>key(other)!==id&&overlaps(window,other));

      if(siblings.some(other=>known.get(key(other))!=='alive'&&known.get(key(other))!=='dead'))continue;
      if(!siblings.some(other=>known.get(key(other))==='alive'))await this.onEnded(window);
      if(window!==report)this.store.setSetting(setting,this.windows().filter(value=>key(value)!==id));
    }
  }
}
