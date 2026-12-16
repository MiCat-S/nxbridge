import {unlinkSync} from 'node:fs';
import path from 'node:path';
import {atomicJson,readJson} from '../shared/files.js';
import {probeBrokerOwner} from './broker-owner.js';
import type {BrokerUpgradePending} from './broker-upgrade.js';

const retryFile=(home:string)=>path.join(home,'run','broker-upgrade-retry.json');
const limit=3;
type Failure={code:string;since:number;count:number;step:'repair'|'powershell'|'update'};
export type UpgradeRetry={attempts:number;retryAt:number;legacy:number;failure?:Failure;owner?:string|null};
export type UpgradeNotice={zh:string;en:string;action:boolean};
const initial=(owner?:string|null):UpgradeRetry=>({attempts:0,retryAt:0,legacy:0,owner});


export function upgradeOwner(home:string){
  try{
    const {state,owner}=probeBrokerOwner(home);
    if(state!=='held')return{id:null};
    if(owner)return{id:JSON.stringify([owner.pid,owner.startedAt,owner.generation]),buildId:owner.state==='serving'?owner.buildId:undefined};
  }catch{                           }
}

export function retryForOwner(state:UpgradeRetry,owner:string|null|undefined):UpgradeRetry{
  if(owner===undefined||owner===state.owner)return state;

  if(state.owner===undefined&&!state.legacy&&!state.failure)return{...state,owner};
  return initial(owner);
}


export function readUpgradeRetry(home:string,intent:BrokerUpgradePending):UpgradeRetry{
  try{
    const saved=readJson<BrokerUpgradePending&UpgradeRetry>(retryFile(home));
    if(saved.buildId!==intent.buildId||saved.createdAt!==intent.createdAt||
      saved.repairLegacy!==undefined&&saved.repairLegacy!==intent.repairLegacy)return initial();
    const {attempts,retryAt,legacy=0,failure,owner}=saved;
    if(!Number.isSafeInteger(attempts)||attempts<0||!Number.isFinite(retryAt)||
      !Number.isInteger(legacy)||legacy<0||legacy>8||owner!=null&&typeof owner!=='string'||
      failure&&(!Number.isInteger(failure.count)||failure.count<1||failure.count>limit||
        !Number.isFinite(failure.since)||!validCode(failure.code)||transient.has(failure.code)))return initial();
    return{attempts,retryAt,legacy,failure,owner};
  }catch{return initial();}
}

export function clearUpgradeRetry(home:string):void{
  try{unlinkSync(retryFile(home));}catch{                          }
}

export function saveUpgradeRetry(home:string,intent:BrokerUpgradePending,state:UpgradeRetry):void{
  atomicJson(retryFile(home),{...intent,...state});
}

export function pausedUpgrade(state:UpgradeRetry):boolean{
  return state.legacy>=limit||(state.failure?.count??0)>=limit;
}


export function currentUpgradeRetry(home:string,intent:BrokerUpgradePending):UpgradeRetry{
  const saved=readUpgradeRetry(home,intent);
  return pausedUpgrade(saved)?retryForOwner(saved,upgradeOwner(home)?.id):saved;
}

const updateTerminal=process.platform==='win32'?'普通 PowerShell 窗口':'普通终端';
export const updateStep='请在 AI 工具外的'+updateTerminal+'里运行 nxbridge update。';

function stepFor(code:string):Failure['step']{
  if(code==='bootstrap_context_unavailable')return 'powershell';
  if(['broker_owner_busy','broker_owner_unverified','broker_generation_unknown','broker_legacy_unverified','handoff_descriptor_invalid'].includes(code))return 'repair';
  return 'update';
}


const transient=new Set(['handoff_busy','handoff_retry','handoff_legacy_wait','broker_changed','broker_reservation_lost',
  'broker_startup_busy','broker_start_pending','restart_in_progress','starting','stopping','rpc_backpressure',
  'timeout','broker_timeout','ETIMEDOUT','disconnected','ECONNRESET','EPIPE','broker_shutdown_unconfirmed','broker_update_unconfirmed']);
const validCode=(code:unknown):code is string=>typeof code==='string'&&/^[a-zA-Z0-9_]{1,64}$/.test(code);

function retryDelay({attempts,legacy,failure}:UpgradeRetry):number{
  if(failure?.count===limit)return 3600_000;
  if(legacy>=limit)return Math.min(900_000,30_000*2**(legacy-limit));
  return Math.min(30_000,2000*2**Math.max(0,attempts-1));
}


export function canResumeUpgrade(state:UpgradeRetry,source:'activity'|'patrol',now=Date.now()):boolean{

  const maxDelay=state.legacy>=limit&&state.failure?.count!==limit?900_000:retryDelay(state);
  return !(source==='patrol'&&pausedUpgrade(state))&&(state.retryAt<=now||state.retryAt-now>maxDelay);
}

export function beginUpgradeRetry(state:UpgradeRetry,now=Date.now()):UpgradeRetry{
  const next={...state,attempts:Math.min(state.attempts+1,8)};
  return{...next,retryAt:now+retryDelay(next)};
}


export function settleUpgradeRetry(state:UpgradeRetry,result:{failure?:{code?:string};legacySeal?:true;brokerUpgradePending?:true;upgradeHeld?:true;brokerUpgradeUnconfirmed?:true},now=Date.now()):UpgradeRetry{
  const code=result.failure&&!result.brokerUpgradeUnconfirmed&&!result.brokerUpgradePending?
    validCode(result.failure.code)?result.failure.code:'handoff_failed':undefined;
  const previous=state.failure?.code===code?state.failure:undefined;
  const failure=code&&!transient.has(code)?
    {code,since:previous?.since??now,count:Math.min(limit,(previous?.count??0)+1),step:stepFor(code)}:undefined;

  const legacy=result.brokerUpgradePending?0:result.legacySeal&&result.brokerUpgradeUnconfirmed?Math.min(8,state.legacy+1):state.legacy;
  const next={...state,attempts:result.upgradeHeld?0:state.attempts,legacy,failure};
  return{...next,retryAt:now+retryDelay(next)};
}

export const upgradePendingNotice={
  zh:'新版本已安装，旧版协调器还没交接完。继续使用 nxbridge 时会自动重试，不需要你操作。',
  en:'The new version is installed. The previous broker has not finished handing over. nxbridge will retry automatically during use. No action needed.'};


export function upgradeNotice(state:UpgradeRetry):UpgradeNotice|undefined{
  if(!pausedUpgrade(state))return;
  const failure=state.failure;
  if(!failure||failure.count<limit)return{action:false,...upgradePendingNotice};
  return upgradeFailureNotice(failure.code);
}

export function upgradeFailureNotice(failureCode:string):UpgradeNotice{
  const code=validCode(failureCode)?failureCode:'handoff_failed';
  const step=stepFor(code),owner=code==='broker_owner_busy',legacy=code==='broker_legacy_repair_required';
  const zh=step==='repair'?(owner?'旧协调器没有响应。':'无法核验旧协调器的身份。')+
    '请运行 nxbridge repair 查看，确认后运行 nxbridge repair --apply 恢复。':
    step==='powershell'?'无法确认后台能独立运行。请在 AI 工具外的普通 PowerShell 窗口里运行 nxbridge update。':
    (legacy?'还需要清理旧版协调器。':'协调器交接失败（'+code+'）。')+updateStep;
  const en=step==='repair'?(owner?'The previous broker is not responding. ':'Could not verify the previous broker’s identity. ')+
    'Run nxbridge repair to preview, then nxbridge repair --apply after confirmation.':
    step==='powershell'?'Could not verify independent startup. Run nxbridge update in a normal PowerShell window outside AI tools.':
    (legacy?'An older broker still needs cleanup. ':'Broker handoff failed ('+code+'). ')+'Run nxbridge update in a normal terminal outside AI tools.';
  return{action:true,zh:'自动升级已暂停。'+zh,en:'Automatic upgrade paused. '+en};
}
