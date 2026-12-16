import {remainingTime} from '../shared/time-budget.js';
import {readBrokerUpgradePending,sameBrokerUpgrade} from './broker-upgrade.js';
import {pausedUpgrade,readUpgradeRetry,upgradeFailureNotice,upgradeNotice,upgradeOwner,type UpgradeNotice} from './broker-upgrade-retry.js';
import type {RpcClient} from './rpc.js';

type Problem={owner:string;member_id?:string;code?:string;zh?:string;en?:string};
type Projection={problems?:Problem[];status_bar?:{info?:string;user?:string}};
type OldStatus=Projection&{lines?:string[];rooms?:Projection[];pairs?:Projection[];pair?:Projection|null;
  integrationIssues?:{code:string;state?:string}[];capabilities?:Pick<OldStatus,'integrationIssues'>};

type Published=(home:string,buildId:string)=>unknown;

async function clientNotice(home:string,published:Published,rpc:RpcClient,deadline?:number):Promise<UpgradeNotice|undefined>{
  try{
    const intent=readBrokerUpgradePending(home,true);
    if(!intent)return;
    const retry=readUpgradeRetry(home,intent);
    if(!pausedUpgrade(retry))return;
    const owner=upgradeOwner(home);
    if(owner){
      if(owner.id===retry.owner&&owner.buildId&&owner.buildId!==intent.buildId&&published(home,intent.buildId))return upgradeNotice(retry);
      return;
    }

    const ping=await rpc.request<{runtime?:{buildId?:string}}>('ping',{},{timeout:remainingTime(deadline,500)});
    const serving=ping?.runtime?.buildId;
    if(typeof serving!=='string'||!serving||serving===intent.buildId)return;
    if(sameBrokerUpgrade(intent,readBrokerUpgradePending(home,true))&&published(home,intent.buildId)&&
      pausedUpgrade(readUpgradeRetry(home,intent))&&!upgradeOwner(home))return upgradeFailureNotice('broker_owner_unverified');
  }catch{                             }
}


const waiting=(text?:string)=>text?.startsWith('nxbridge 正在升级，')||text?.startsWith('nxbridge is upgrading.');
function withoutWait<T extends Projection>(status:T):T{
  const result={...status};
  if(status.problems)result.problems=status.problems.filter(p=>!waiting(p.en)&&!waiting(p.zh));
  if(waiting(status.status_bar?.info)){
    result.status_bar={...status.status_bar};
    delete result.status_bar.info;
  }
  return result;
}
export async function withUpgradeStatus<T>(home:string,params:unknown,value:T,published:Published,rpc:RpcClient,deadline?:number):Promise<T>{
  if(!value||typeof value!=='object')return value;
  const status=value as OldStatus,model=(params as {model_view?:boolean}|undefined)?.model_view;

  if(status.problems?.some(p=>p.code==='broker_upgrade_pending'))return value;
  const notice=await clientNotice(home,published,rpc,deadline);if(!notice)return value;
  const problem={code:'broker_upgrade_pending',owner:notice.action?'user':'auto',en:notice.en,...(!model?{zh:notice.zh}:{})};
  const result=withoutWait(status);
  result.problems=[problem,...result.problems?.filter(p=>p.en!==notice.en)??[]];

  if(status.rooms)result.rooms=status.rooms.map(withoutWait);
  if(status.pairs)result.pairs=status.pairs.map(withoutWait);
  if(status.pair)result.pair=withoutWait(status.pair);
  if(status.lines)result.lines=[...status.lines.filter(line=>line!==notice.en&&!waiting(line)),notice.en];
  if(!model&&result.status_bar){
    const bar=result.status_bar={...result.status_bar};
    if(notice.action)bar.user??=notice.zh;
    else bar.info??=notice.zh;
  }
  const current=(issue:{code:string;state?:string})=>issue.code!=='hooks_refresh_pending'||issue.state!=='service_upgrading';
  if(status.integrationIssues)result.integrationIssues=status.integrationIssues.filter(current);
  if(status.capabilities?.integrationIssues)result.capabilities={...status.capabilities,integrationIssues:status.capabilities.integrationIssues.filter(current)};
  return result as T;
}
