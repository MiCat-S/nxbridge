import {existsSync} from 'node:fs';
import path from 'node:path';
import {hostEnabled} from '../config/host-enabled.js';
import {BridgeError} from '../shared/errors.js';
import type {AgySyncStatus} from '../shared/agy-plugin-text.js';
import {atomicJson,readJson} from '../shared/files.js';
import {readAgyPlugin} from '../hosts/agy/plugin.js';
import type {BridgeConfig} from '../types.js';
import {agyDirectoryBusy,configuredAgyDirectory,installAgyPlugin,nativeAgyPlugin,preflightAgyPlugin} from './agy-plugin.js';
import {AgyPluginTicket,agyInstallLimit,agyPluginIssue,deferAgyPlugin,pluginChanged,sameAgySetup,type AgySyncState} from './agy-plugin-ticket.js';
import {agyPluginInstallCommand,inspectAgyListing,lastAgyObservation,matchesAgyRelease,observeAgyListing,type AgyListing} from './agy-plugin-files.js';
import {pendingBrokerRuntime,verifyPublish} from './runtime-install.js';
import {withSetupRecoveryLock} from './setup-journal.js';

export type {AgySyncState} from './agy-plugin-ticket.js';

const interval=15_000,inspectionInterval=240_000,statusBudget=1500;

function readOnly(state:AgySyncState){
  return (state.agySync?.failures??0)>=agyInstallLimit||agyPluginIssue(state)==='checkPlugin';
}

function completedUpdate(home:string,state:AgySyncState){
  const {agySync:pending,agyDirectory:directory}=state;
  if(!pending||!directory)return false;
  const runtime=pendingBrokerRuntime(home,pending.buildId);
  return !!runtime&&matchesAgyRelease(directory,path.dirname(runtime.entry));
}


function agySyncStatus(state:AgySyncState,live:AgyListing|undefined,repair?:string,denied?:boolean,updated=false):AgySyncStatus|undefined{
  const issue=agyPluginIssue(state,live),pending=state.agySync,since=pending?.since;
  if(live==='foreign')repair=undefined;
  if(issue==='removed'||issue==='disabled'||issue==='checkPlugin')
    return {since,plugin:issue==='checkPlugin'?undefined:issue,repair,userStep:issue==='checkPlugin'?issue:undefined};
  if(live==='enabled'&&(updated||pending?.repair&&(pending.failures??0)<agyInstallLimit))return;
  if(pending&&(denied??pending.denied))return {since,denied:state.agyDirectory};
  if(live==='unlisted'&&!pending?.repair||live==='foreign')return;
  return {since,plugin:pending?.repair?'incomplete' as const:issue,repair,
    failures:pending?.failures,failure:pending?.failure,exhausted:(pending?.failures??0)>=agyInstallLimit};
}

export function diagnosedAgySync(home:string,state:AgySyncState,listing:AgyListing,command?:string){
  return agySyncStatus(state,listing,command,undefined,listing==='enabled'&&completedUpdate(home,state));
}


export class AgyPluginSync {
  private readonly file:string;
  private pending?:AgySyncState['agySync'];
  private snapshot?:AgySyncState;
  private inspection?:ReturnType<AgyPluginSync['readListing']>;
  private inspectAt=Date.now()+inspectionInterval;
  private directory?:string;
  private repair?:string;
  private baseline?:ReturnType<typeof lastAgyObservation>;
  private updated?:ReturnType<typeof lastAgyObservation>;
  private denied?:boolean;
  private next=0;
  private delay=interval;
  constructor(private home:string,private buildId:string,private config:BridgeConfig,
    private native=nativeAgyPlugin,private inspect=async(home:string,directory:string)=>{
      if(path.relative(configuredAgyDirectory(this.config),directory)!=='')throw pluginChanged();
      return agyDirectoryBusy(home,directory);
    }){
    this.file=path.join(home,'setup-state.json');
    this.refresh();
  }
  private refresh(){
    const state=existsSync(this.file)?readJson<AgySyncState>(this.file):undefined;
    const enabled=!state?.disabled&&hostEnabled(this.config,'agy');
    const pending=enabled&&state?.agySync?.buildId===this.buildId?state.agySync:undefined;
    const plugin=enabled?state?.agyPluginStatus:undefined;
    const directory=enabled?state?.agyDirectory??configuredAgyDirectory(this.config):undefined;
    if(directory!==this.directory||this.pending?.id!==pending?.id||this.snapshot?.agyPluginStatus!==plugin){
      this.baseline=directory?lastAgyObservation(this.home,directory):undefined;
      this.updated=undefined;
      this.denied=undefined;
      if(plugin||state&&pending&&readOnly(state))this.inspectAt=0;
    }
    this.pending=pending;

    this.snapshot=enabled&&state?{agyInstalled:state.agyInstalled,agyDirectory:directory,agyPluginVerified:state.agyPluginVerified,
      agyPluginStatus:plugin,agySync:pending}:undefined;
    this.directory=directory;
    this.repair=directory&&(state?.agyInstalled||pending||plugin||lastAgyObservation(this.home,directory))?agyPluginInstallCommand(this.home):undefined;
    return state;
  }
  get since(){return hostEnabled(this.config,'agy')?this.pending?.since:undefined;}
  private get observed(){
    const observation=this.directory?lastAgyObservation(this.home,this.directory):undefined;
    return observation!==this.baseline?observation?.state:undefined;
  }
  get status(){
    if(!hostEnabled(this.config,'agy'))return;
    return agySyncStatus(this.snapshot??{},this.observed,this.repair,this.denied,
      !!this.updated&&this.updated===lastAgyObservation(this.home,this.directory!));
  }


  private async readListing(state:AgySyncState,directory:string,deadline?:number){
    const configured=configuredAgyDirectory(this.config),runtime=pendingBrokerRuntime(this.home,this.buildId);
    if(!runtime||path.relative(configured,directory)!=='')return;
    let prior=lastAgyObservation(this.home,directory);
    const current=()=>{
      if(!hostEnabled(this.config,'agy')||configuredAgyDirectory(this.config)!==configured||
        prior!==lastAgyObservation(this.home,directory)||pendingBrokerRuntime(this.home,this.buildId)?.entry!==runtime.entry)return;
      const latest=readJson<AgySyncState>(this.file);
      if(!latest.disabled&&!latest.pendingSetup&&sameAgySetup(latest,state))return latest;
    };
    const control=await this.native(this.config,this.home,deadline);
    if(!control||path.relative(control.directory,directory)!==''||!current())return;
    const record=await readAgyPlugin(control.run);
    if(!current())return;
    const listing=observeAgyListing(this.home,directory,record);
    prior=lastAgyObservation(this.home,directory);
    this.updated=listing==='enabled'&&completedUpdate(this.home,state)?prior:undefined;
    return {listing,record,current};
  }
  private check(state:AgySyncState,deadline?:number){
    const directory=state.agyDirectory;
    if(!directory||!state.agyInstalled||state.pendingSetup||state.disabled||state.agySync&&state.agySync.buildId!==this.buildId||
      !hostEnabled(this.config,'agy'))return;
    return this.inspection??=this.readListing(state,directory,deadline).finally(()=>{this.inspection=undefined;});
  }


  async inspectStatus(){
    let timer:NodeJS.Timeout|undefined;
    try{
      if(this.next===Infinity&&!this.inspection)return;
      const state=this.refresh();
      const check=state&&this.check(state,performance.now()+statusBudget);
      if(check)await Promise.race([check,new Promise<void>(done=>{timer=setTimeout(done,statusBudget);})]);
    }catch{                          }
    finally{clearTimeout(timer);}
  }


  private async reconcile(state:AgySyncState,directory:string){
    const exhausted=(state.agySync?.failures??0)>=agyInstallLimit;
    if(state.pendingSetup)return;
    if(state.agySync||this.observed!=='incomplete'){
      if(!state.agySync&&!state.agyPluginStatus||Date.now()<this.inspectAt)return;
    }
    this.inspectAt=Date.now()+inspectionInterval;
    const result=await this.check(state);
    if(!result)return;
    const {listing,record,current}=result;
    const issue=agyPluginIssue(state,listing);
    const repair=listing==='incomplete'&&!exhausted;
    if(!repair&&listing!=='enabled'&&listing!=='disabled'&&issue!=='removed')return;
    const status=listing==='enabled'?undefined:listing==='disabled'?'disabled':'removed';
    if(!repair&&!exhausted&&status===state.agyPluginStatus&&state.agyPluginVerified)return;
    return withSetupRecoveryLock(this.home,async()=>{
      const latest=current();
      if(!latest||inspectAgyListing(this.home,directory,record)!==listing)return;

      if(latest.agySync&&record&&(repair||listing==='enabled'&&!completedUpdate(this.home,latest))){
        if(exhausted)return;
        latest.agyPluginVerified=true;
        latest.agySync.installed=true;
        delete latest.agySync.attempted;
        delete latest.agySync.denied;
        if(!repair)delete latest.agySync.repair;
        delete latest.agyPluginStatus;
        atomicJson(this.file,latest);
        this.refresh();
        return;
      }
      if(repair){
        deferAgyPlugin(latest,directory,this.buildId,true);
        latest.agySync!.repair=true;
        delete latest.agyPluginStatus;
      }else{
        latest.agyPluginVerified=true;latest.agyPluginStatus=status;delete latest.agySync;
      }
      atomicJson(this.file,latest);
      this.refresh();
      this.inspectAt=Date.now()+inspectionInterval;
      if(repair)return latest;
    });
  }
  due(now=Date.now()){return now>=this.next;}
  async poll(){
    if(!this.due())return;
    this.next=Infinity;
    let wait=interval,processing=false;
    try{
      const saved=this.refresh(),directory=saved?.agyDirectory;
      if(!saved?.agyInstalled||!directory||!this.directory)return;
      const state=this.pending&&!readOnly(saved)?saved:await this.reconcile(saved,directory);
      if(!state)return;
      processing=true;
      wait=this.delay;
      this.delay=Math.min(300_000,this.delay*2);
      if(state.pendingSetup)return;
      let busy:boolean;
      try{busy=await this.inspect(this.home,directory);}
      catch(error){
        if(!(error instanceof BridgeError)||error.code!=='agy_plugin_probe_failed')throw error;

        await withSetupRecoveryLock(this.home,async()=>{
          const ticket=new AgyPluginTicket(this.home,state,()=>hostEnabled(this.config,'agy')&&
            path.relative(configuredAgyDirectory(this.config),directory)===''&&!!pendingBrokerRuntime(this.home,this.buildId));
          ticket.defer('retry','probe');
          this.denied=false;
        });
        return;
      }
      this.denied=false;
      if(busy)return;
      await withSetupRecoveryLock(this.home,async()=>{
        const runtime=pendingBrokerRuntime(this.home,this.buildId);
        if(!runtime)return;
        const envDirectory=configuredAgyDirectory(this.config);
        const ticket=new AgyPluginTicket(this.home,state,()=>hostEnabled(this.config,'agy')&&
          configuredAgyDirectory(this.config)===envDirectory&&pendingBrokerRuntime(this.home,this.buildId)?.entry===runtime.entry);
        ticket.check();
        const target=await this.native(this.config,this.home);
        ticket.check();
        if(!target||path.relative(target.directory,directory)!=='')return;
        const source=path.dirname(runtime.entry);
        if(verifyPublish(source).buildId!==this.buildId)return;
        const before=await preflightAgyPlugin(target,this.home,source);
        ticket.check();
        if(ticket.observe(before.enabled,before.unlisted))return;
        const update=await installAgyPlugin(target,this.home,source,ticket);
        this.denied=update.mode==='deferred'&&update.reason==='denied';
      });
    }catch(error){
      if(error instanceof BridgeError&&error.code==='agy_plugin_access_denied')this.denied=true;
      else if(error instanceof BridgeError&&error.code==='setup_changed')wait=interval;
      else if(!(error instanceof BridgeError&&['setup_in_progress','agy_plugin_conflict','agy_plugin_unverified','agy_plugin_invalid'].includes(error.code)))
        throw error;
    }finally{
      this.next=Date.now()+wait;
      const old=this.pending;
      if(processing)this.refresh();
      if(!this.pending||!old||this.pending.id!==old.id||this.pending.since!==old.since){
        this.delay=interval;
        this.next=Date.now()+interval;
      }
    }
  }
}
