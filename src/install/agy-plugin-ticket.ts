import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {BridgeError} from '../shared/errors.js';
import type {AgyListing} from './agy-plugin-files.js';
import type {AgyInstallFailure,AgyPluginIssue} from '../shared/agy-plugin-text.js';
import {atomicJson,readJson} from '../shared/files.js';

export const agyInstallLimit=3;
interface AgyPending {
  id?:string;
  buildId:string;
  since:number;
  installed:boolean;
  attempted?:true;
  repair?:true;
  failures?:number;
  failure?:AgyInstallFailure;
  denied?:true;
}
export interface AgySyncState {
  agyInstalled?:boolean;
  agyPrivateUnavailable?:true;
  agyPluginVerified?:true;
  agyDirectory?:string;
  agySync?:AgyPending;
  agyPluginStatus?:'removed'|'disabled';
  pendingSetup?:unknown;
  disabled?:boolean;
}


export function agyPluginIssue(state:AgySyncState,observed?:AgyListing):Exclude<AgyPluginIssue,'missing'>|undefined{
  if(observed==='enabled')return;
  if(observed==='disabled'||observed==='incomplete')return observed;
  const verified=state.agyPluginVerified||state.agyPluginStatus||state.agySync?.installed;
  if(!verified&&state.agySync?.attempted)return 'checkPlugin';
  if(!observed||observed==='foreign')return state.agyPluginStatus;
  if(verified)return 'removed';
  if(state.agyInstalled&&(!state.agySync||observed==='unlisted'&&!state.agySync.repair))return 'checkPlugin';
  if(observed==='unlisted')return 'unlisted';
}

export function sameAgySetup(a:AgySyncState,b:AgySyncState){
  return a.agyInstalled===b.agyInstalled&&a.agyDirectory===b.agyDirectory&&a.agyPluginStatus===b.agyPluginStatus&&
    a.agyPluginVerified===b.agyPluginVerified&&isDeepStrictEqual(a.agySync,b.agySync);
}


export function deferAgyPlugin(state:AgySyncState,directory:string,buildId:string,listed:boolean,unlisted=false){
  const prior=state.agySync;
  const attempted=!listed&&agyPluginIssue(state,'absent')==='checkPlugin';

  const repair=unlisted&&agyPluginIssue(state,'unlisted')==='unlisted';
  if(listed)state.agyPluginVerified=true;
  const installed=!!(state.agyPluginVerified||prior?.installed||state.agyPluginStatus);
  state.agyInstalled=true;
  state.agyDirectory=directory;
  state.agySync={id:randomUUID(),buildId,since:prior?.since??Date.now(),installed,
    ...(attempted?{attempted:true}:{}),...(repair?{repair:true}:{})};
}

export const pluginChanged=()=>new BridgeError('setup_changed','Gemini 插件的安装目标已改变，未继续原来的更新。');


export class AgyPluginTicket {
  private readonly file:string;
  constructor(home:string,private state:AgySyncState,private valid:()=>boolean){
    this.file=path.join(home,'setup-state.json');
  }
  private read(check=true){
    const latest=readJson<AgySyncState>(this.file);
    if(!latest.agyInstalled||!latest.agySync||!sameAgySetup(latest,this.state)||
      check&&(latest.disabled||JSON.stringify(latest.pendingSetup)!==JSON.stringify(this.state.pendingSetup)||!this.valid()))throw pluginChanged();
    return latest;
  }
  check(){this.read();}
  get repairing(){return !!this.state.agySync?.repair;}
  private save(pending:AgyPending|undefined,status:AgySyncState['agyPluginStatus'],check=true){
    const latest=this.read(check);

    if(pending){
      if(!pending.attempted)delete pending.attempted;
      if(!pending.denied)delete pending.denied;
      if(!pending.failures)delete pending.failures;
    }
    latest.agySync=pending;
    latest.agyPluginStatus=status;
    if(!pending||pending.installed)latest.agyPluginVerified=true;
    atomicJson(this.file,latest);
    this.state.agySync=pending;
    this.state.agyPluginStatus=status;
    this.state.agyPluginVerified=latest.agyPluginVerified;
  }

  observe(enabled:boolean|undefined,unlisted=false){
    const pending=this.state.agySync!;
    if(enabled===undefined){
      const issue=agyPluginIssue(this.state,unlisted?'unlisted':'absent');
      if(issue==='checkPlugin'){
        if(!pending.attempted)this.mark();
        return issue;
      }
      if(issue==='removed'){this.save(undefined,issue);return issue;}
    }else{
      const status=enabled?undefined:'disabled';
      if(!pending.installed||pending.attempted||this.state.agyPluginStatus!==status)
        this.save({...pending,installed:true,attempted:undefined},status);
    }
  }
  mark(){this.save({...this.state.agySync!,attempted:true,denied:undefined},this.state.agyPluginStatus);}

  defer(reason:'denied'|'retry'|'busy',failure?:AgyInstallFailure){
    const pending=this.state.agySync!,denied=reason==='denied'?true:undefined;
    if(reason!=='retry'&&pending.denied===denied&&!pending.attempted)return;

    this.save({...pending,attempted:reason==='denied'?pending.attempted:undefined,denied,
      ...(reason==='retry'?{failures:(pending.failures??0)+1,failure}:{})},this.state.agyPluginStatus);
  }

  unwritten(){
    const pending=this.state.agySync!;
    if(pending.attempted)this.save({...pending,attempted:undefined},this.state.agyPluginStatus,false);
  }
  acknowledged(){
    this.save({...this.state.agySync!,installed:true,attempted:undefined},this.state.agyPluginStatus);
  }
  complete(enabled:boolean){this.save(undefined,enabled?undefined:'disabled');}
}
