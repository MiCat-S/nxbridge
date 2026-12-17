import type {Store} from '../../storage/store.js';
import {effectEndpoint} from '../../storage/effect-scope.js';
import type {Endpoint,Peer} from '../../types.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import {codexRuntimeRoute} from '../../hosts/codex/codex-lineage.js';
import {isCodexIdentityError} from '../../hosts/codex/codex-client-identity.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import {BridgeError} from '../../shared/errors.js';
import {codexDeliveryHoldText} from '../delivery/codex-delivery-hold-text.js';

const deliveryNames={wake:['新消息提醒','wake'],continuation:['继续工作的请求','continuation'],notice:['通知','notice'],pending:['继续工作的请求','continuation']} as const;
type DeliveryKind=keyof typeof deliveryNames;
export type IdentityOffer={token:string;wake:number;continuation:boolean;notice:number};
interface IdentityConsent {
  offer(peer:Peer):IdentityOffer|undefined;
  revoke(id:string):void;
}
export class IdentityDeliveryHold extends BridgeError {
  constructor(readonly delivery:DeliveryKind){
    super('delivery_unsettled','上次的'+deliveryNames[delivery][0]+'还没确认是否送到，这次没有重启后台 Codex。');
  }
}
function deliveryText(id:string,kind:DeliveryKind,offer?:IdentityOffer){
  const [zh,en]=deliveryNames[kind],open='nxbridge open codex --member '+id;
  if(kind==='pending')return{
    status:'后台 Codex 的连接中断后重新连上了，上次让它继续工作的请求还没处理。原进程和请求都保留着。请运行 '+open+' 打开它，让它在原会话里接着处理上次收到的消息；做完后会自动核对。',
    model:'Background Codex client identity changed. The continuation is pending. The process and request were kept. Run '+open+' and ask Codex to continue the last message in the original session. The completed turn will be checked automatically.'};
  if(offer){
    const kinds=(['wake','continuation','notice'] as const).filter(key=>offer[key]);
    const command='nxbridge restart codex --member '+id+' --accept-unconfirmed '+offer.token;
    return{status:'后台 Codex 的连接中断后重新连上了，没法确认上次的'+kinds.map(key=>deliveryNames[key][0]).join('、')+'有没有送到。原进程和消息都还在，不会自动重发。如果能接受它可能没送到，在独立终端运行 '+command+'，会在原会话上重启后台 Codex。',
      model:'Background Codex client identity changed. Delivery of the last '+kinds.map(key=>deliveryNames[key][1]).join(', ')+' is unconfirmed. The process and request were kept without automatic replay. Only with explicit user approval of possible non-delivery, run '+command+' from a terminal outside Codex to keep the same session. Run '+open+' to inspect the last turn first.'};
  }
  return{status:'后台 Codex 的连接中断后重新连上了，没法确认上次的'+zh+'有没有送到。原进程和消息都还在，不会自动重发。可以运行 '+open+' 打开它，看最后一轮有没有做完。',
    model:'Background Codex client identity changed. The last '+en+' is unconfirmed. The process and request were kept without automatic replay. Run '+open+' to inspect the last turn.'};
}
interface IdentityHold {scope:string;code:string;since:number;message:string;attempts:number;delivery?:DeliveryKind}
export interface IdentityProbe {peer:Peer;endpoint:Endpoint;membership:CooperationMembership;scope:string;authorized:()=>boolean}
const key=(id:string)=>'codexIdentity:'+id;


function identityScope(store:Store,peer:Peer,endpoint:Endpoint,member:CooperationMembership):string{
  const native=endpoint.native??endpoint;
  return JSON.stringify([member.id,member.membershipId,peer.sessionId,peer.owner,store.bindings.current(peer.id)?.epoch,
    endpoint.bindingEpoch,codexRuntimeRoute(endpoint),native.pid,native.procStart,native.generationFormat,endpoint.daemon?.address]);
}
export function identityHold(store:Store,peer:Peer,endpoint?:Endpoint,member?:CooperationMembership):IdentityHold|undefined{
  const hold=store.setting<IdentityHold>(key(peer.id));
  if(!hold?.scope)return;
  member??=store.cooperationFor(peer.id);
  const current=endpoint??identityEndpoint(store,peer);
  if(current&&member&&hold.scope===identityScope(store,peer,current,member))return hold;
}
function identityEndpoint(store:Store,peer:Peer){
  const active=effectEndpoint(store,peer,store.bindings.current(peer.id));
  if(active!==undefined)return active;
  return store.endpoints(peer.id).filter(ep=>ep.mode==='app-server').sort((a,b)=>b.seenAt-a.seenAt)[0];
}

export class CodexIdentities {
  private probes=new Map<string,IdentityProbe>();
  private observations=new Map<string,{verified?:string}>();
  constructor(private store:Store,private observe:(peer:Peer,endpoint:Endpoint,member:CooperationMembership)=>()=>boolean,private consent?:IdentityConsent){}
  private observation(id:string){
    let current=this.observations.get(id);
    if(!current){current={};this.observations.set(id,current);}
    return current;
  }

  watch(peer:Peer,endpoint:Endpoint,membership=this.store.cooperationFor(peer.id)){
    if(!membership||!peer.sessionId||peer.host!=='codex'||endpoint.pendingContext)return;
    const authorized=this.observe(peer,endpoint,membership),connection=this.observation(peer.id);
    return(error:unknown)=>{
      if(!isCodexIdentityError(error))return false;

      if(connection===this.observations.get(peer.id)&&authorized()&&!identityHold(this.store,peer,endpoint,membership)){
        this.probes.delete(peer.id);
        this.record(peer.id,identityScope(this.store,peer,endpoint,membership),error.code,error.message,false);
      }
      return true;
    };
  }
  begin(peer:Peer,endpoint:Endpoint,member=this.store.cooperationFor(peer.id),changedOnly=false):IdentityProbe|undefined{
    if(!member||!peer.sessionId||peer.host!=='codex'||endpoint.pendingContext)return;
    const scope=identityScope(this.store,peer,endpoint,member),previous=this.probes.get(peer.id);
    if(previous?.scope===scope&&previous.membership.kind===member.kind&&this.current(previous)||
      changedOnly&&this.observations.get(peer.id)?.verified===member.kind+scope)return;
    const authorized=this.observe(peer,endpoint,member);
    if(!authorized())return;
    const probe={peer,endpoint,membership:member,scope,authorized};
    this.probes.set(peer.id,probe);
    return probe;
  }
  current(probe:IdentityProbe):boolean{
    const id=probe.peer.id;
    return this.probes.get(id)===probe&&probe.authorized();
  }
  verified(probe:IdentityProbe):void{
    if(!this.current(probe)){this.finish(probe);return;}
    const id=probe.peer.id;
    this.observation(id).verified=probe.membership.kind+probe.scope;
    this.consent?.revoke(id);
    if(this.store.setting(key(id)))this.store.deleteSetting(key(id));
    this.finish(probe);
  }
  hold(probe:IdentityProbe,code:string,reason:string|IdentityDeliveryHold,failed=false):IdentityHold|undefined{
    if(!this.current(probe))return;
    return this.record(probe.peer.id,probe.scope,code,reason,failed);
  }
  private record(id:string,scope:string,code:string,reason:string|IdentityDeliveryHold,failed:boolean):IdentityHold{
    const prior=this.store.setting<IdentityHold>(key(id));
    this.observations.delete(id);
    const previous=prior?.scope===scope?prior:undefined;
    if(!previous||!(reason instanceof IdentityDeliveryHold)||reason.delivery==='pending')this.consent?.revoke(id);
    const hold={scope,code,since:previous?.since??Date.now(),message:'投递已暂停：'+redactDiagnosticText(typeof reason==='string'?reason:reason.message),
      ...(reason instanceof IdentityDeliveryHold?{delivery:reason.delivery}:{}),
      attempts:Math.min(3,(previous?.attempts??0)+Number(failed))};
    if(!previous||previous.code!==code||previous.message!==hold.message||previous.attempts!==hold.attempts||previous.delivery!==hold.delivery)this.store.setSetting(key(id),hold);
    return hold;
  }
  finish(probe:IdentityProbe):void{
    if(this.probes.get(probe.peer.id)===probe)this.probes.delete(probe.peer.id);
  }
  invalidate(id:string):void{
    this.consent?.revoke(id);
    this.probes.delete(id);
    this.observations.delete(id);
  }
  repair(id:string):void{
    const peer=this.store.getPeer(id),pending=this.probes.get(id),member=this.store.cooperationFor(id);
    if(pending&&!this.current(pending))this.finish(pending);
    if(!peer||!member||!peer.enabled)this.invalidate(id);
    if(!this.store.rawSetting(key(id)))return;
    const endpoint=peer&&member&&identityEndpoint(this.store,peer);

    if(endpoint===null){this.invalidate(id);return;}
    if(!peer||!endpoint||!identityHold(this.store,peer,endpoint,member)){
      this.consent?.revoke(id);this.store.deleteSetting(key(id));
    }
  }
  issue(id:string){
    const peer=this.store.getPeer(id),hold=peer?.host==='codex'&&identityHold(this.store,peer);
    if(!hold)return;
    const offer=hold.delivery&&hold.delivery!=='pending'?this.consent?.offer(peer):undefined;
    const {status:zh,model:en}=hold.delivery?deliveryText(id,hold.delivery,offer):codexDeliveryHoldText('identity_unverified');

    return{peerId:id,host:'codex' as const,code:hold.code,since:hold.since,message:hold.delivery?'投递已暂停：'+zh:hold.message,
      human_message:zh,model_message:en,status_text:{zh,en},...(!hold.delivery?{retrying:true}:{}),...(offer?{unconfirmed:offer}:{})};
  }
}
