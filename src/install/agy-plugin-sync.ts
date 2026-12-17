import {existsSync} from 'node:fs';
import path from 'node:path';
import {hostEnabled} from '../config/host-enabled.js';
import {atomicJson,readJson,sameDirectory} from '../shared/files.js';
import type {BridgeConfig} from '../types.js';
import {windowsDirectoryBusy} from '../process/windows/windows-hook-identity.js';
import {installAgyPlugin,nativeAgyPlugin,preflightAgyPlugin} from './agy-plugin.js';
import {pendingBrokerRuntime,verifyPublish} from './runtime-install.js';
import {withSetupRecoveryLock} from './setup-journal.js';

export interface AgySyncState {
  agyInstalled?:boolean;
  agyDirectory?:string;
  agySync?:{buildId:string;since:number;installed:boolean};
  pendingSetup?:unknown;
  disabled?:boolean;
}


export class AgyPluginSync {
  private readonly file:string;
  private pending?:AgySyncState['agySync'];
  private next=0;
  private delay=15_000;
  constructor(private home:string,private buildId:string,private config:BridgeConfig,
    private native=nativeAgyPlugin,private busy=windowsDirectoryBusy){
    this.file=path.join(home,'setup-state.json');
    if(existsSync(this.file)){
      const state=readJson<AgySyncState>(this.file);
      if(!state.disabled&&state.agySync?.buildId===buildId)this.pending=state.agySync;
    }
  }
  get since(){return hostEnabled(this.config,'agy')?this.pending?.since:undefined;}
  due(now=Date.now()){return this.since!==undefined&&now>=this.next;}
  async poll(){
    if(!this.due())return;
    this.next=Infinity;
    try{
      const state=readJson<AgySyncState>(this.file);
      if(state.pendingSetup)return;
      if(!state.agyDirectory||state.disabled||state.agySync?.buildId!==this.buildId){
        this.pending=undefined;return;
      }
      this.pending=state.agySync;

      if(await this.busy(this.home,state.agyDirectory)){
        const latest=readJson<AgySyncState>(this.file);
        if(!latest.pendingSetup)this.pending=!latest.disabled&&latest.agySync?.buildId===this.buildId?latest.agySync:undefined;
        return;
      }
      await withSetupRecoveryLock(this.home,async()=>{
        const current=readJson<AgySyncState>(this.file);
        if(current.pendingSetup)return;
        if(current.disabled||!current.agyInstalled||!current.agyDirectory||
          current.agySync?.buildId!==this.buildId){this.pending=undefined;return;}
        this.pending=current.agySync;
        if(state.agySync?.since!==current.agySync.since||state.agyDirectory!==current.agyDirectory)return;
        const runtime=pendingBrokerRuntime(this.home,this.buildId);
        if(!runtime){this.pending=undefined;return;}
        const target=await this.native(this.config,this.home);
        if(!target||!sameDirectory(target.directory,current.agyDirectory))return;
        const directory=path.dirname(runtime.entry),control={...target,previouslyInstalled:true};
        if(verifyPublish(directory).buildId!==this.buildId)return;
        const before=await preflightAgyPlugin(control,this.home,directory);
        if(!hostEnabled(this.config,'agy'))return;

        if(!current.agySync.installed||before.installed){
          const result=await installAgyPlugin(control,this.home,directory);
          if(result.mode==='deferred')return;
        }

        const latest=readJson<AgySyncState>(this.file);
        if(latest.agySync?.buildId===this.buildId&&latest.agySync.since===current.agySync.since){
          delete latest.agySync;
          atomicJson(this.file,latest);
        }
        this.pending=!latest.disabled&&latest.agySync?.buildId===this.buildId?latest.agySync:undefined;
      });
    }finally{
      this.next=Date.now()+this.delay;
      this.delay=Math.min(300_000,this.delay*2);
    }
  }
}
