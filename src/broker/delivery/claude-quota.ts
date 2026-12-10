import type {Peer} from '../../types.js';
import type {HealthStorage} from '../health/contracts.js';
import type {TurnHealth} from '../health/turn-health.js';

const RESET_BUFFER_MS=30_000;
const MAX_RESET_WAIT_MS=35*24*60*60*1000;
interface QuotaHold {resetAt:number;startedAt:number;}
interface QuotaObservation {sessionId:string;observedAt:number;hold?:QuotaHold;releasedAt?:number;}
type QuotaReader=Pick<HealthStorage,'setting'>;
type QuotaStorage=Pick<HealthStorage,'setting'|'setSetting'>;
const quotaKey=(peer:Peer)=>'claudeQuota:'+peer.id;

function observation(store:QuotaReader,peer:Peer):QuotaObservation|undefined{
  if(peer.host!=='claude'||!peer.sessionId)return;
  const saved=store.setting<QuotaObservation>(quotaKey(peer));
  if(saved?.sessionId===peer.sessionId)return saved;
}

function activeHold(store:QuotaReader,peer:Peer,now:number):QuotaHold|undefined{
  const hold=observation(store,peer)?.hold;
  if(hold&&hold.resetAt+RESET_BUFFER_MS>now)return hold;
}

export function claudeQuotaDeliveryAt(store:QuotaReader,peer:Peer,now=Date.now()):number|undefined{
  const hold=activeHold(store,peer,now);
  if(hold)return hold.resetAt+RESET_BUFFER_MS;
}

export function claudeQuotaNoticeId(store:QuotaReader,peer:Peer,now=Date.now()):string|undefined{
  const hold=activeHold(store,peer,now);
  if(hold)return `claude-quota:${peer.id}:${hold.startedAt}`;
}

export function claudeQuotaDelaysStaleQueue(store:QuotaReader,peer:Peer,cutoff:number):boolean{
  const previous=observation(store,peer);
  if(previous?.hold)return previous.hold.resetAt+RESET_BUFFER_MS>cutoff;
  return previous?.releasedAt!==undefined&&previous.releasedAt>cutoff;
}

export function observeClaudeQuota(store:QuotaStorage,peer:Peer,health:TurnHealth|undefined,now=Date.now()):'held'|'released'|undefined{
  if(peer.host!=='claude'||!peer.sessionId||!health)return;
  const {state,completion,lastEventAt:observedAt,usageLimitResetAt:resetAt}=health;
  const previous=observation(store,peer);
  if(previous&&observedAt<=previous.observedAt)return;
  const key=quotaKey(peer),sessionId=peer.sessionId;
  if(state==='failed'&&resetAt!==undefined&&resetAt>now&&resetAt<=now+MAX_RESET_WAIT_MS){
    const sameHold=previous?.hold?.resetAt===resetAt?previous.hold:undefined;
    store.setSetting(key,{sessionId,observedAt,hold:sameHold??{resetAt,startedAt:observedAt}});
    return sameHold?undefined:'held';
  }
  if(state==='ready'&&(completion==='completed'||completion==='success')&&previous?.hold&&
    health.observedProgressAt!==undefined&&health.observedProgressAt>previous.observedAt){
    // Keep the terminal timestamp so a stale worker snapshot cannot reinstate the hold.
    store.setSetting(key,{sessionId,observedAt,releasedAt:Math.min(observedAt,previous.hold.resetAt+RESET_BUFFER_MS)});
    if(previous.hold.resetAt+RESET_BUFFER_MS>now)return 'released';
  }
}

export function claudeQuotaStatus(store:QuotaReader,peer:Peer,now=Date.now()){
  const deliverAt=claudeQuotaDeliveryAt(store,peer,now);
  if(deliverAt===undefined)return;
  const when=new Date(deliverAt),time=when.toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const day=when.toDateString()===new Date(now).toDateString()?'':`${when.getMonth()+1}/${when.getDate()} `;
  return {deliver_at:deliverAt,status_text:{en:`Usage limit reached. Messages held until ${day}${time} local time.`,zh:`额度用完，消息暂存到 ${day}${time} 后送达`}};
}
