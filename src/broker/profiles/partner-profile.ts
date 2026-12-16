import { z } from 'zod';
import type { Store } from '../../storage/store.js';
import {BridgeError,DeliveryError,describeError} from '../../shared/errors.js';
import {hostLabel,type BridgeConfig,type ModelProfile,type Peer} from '../../types.js';
import type {AgyAdapter} from '../../hosts/agy/adapter.js';
import { captureFrozenProfile, freezesProfile, profileFields, resolveProfileDefaults, type ProfileField, type ProfileSources } from './frozen-profile.js';
import { TAKEOVER_PERMISSION_TOOL_TEXT } from '../recovery/takeover-permission-copy.js';
import { effectiveServiceTier, sameServiceTier, serviceTierNotice } from '../../hosts/codex/codex-service-tier.js';
import { hostControlResult } from '../../shared/host-control-error.js';
import type { EffectiveModelProfile,RecommendedProfileField } from '../../hosts/host-contract.js';
import {matchesRemoteCodexTakeover,takeoverMembershipMatches,type Takeover} from '../recovery/takeover.js';
import {runtimeProfile} from './runtime-profile.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';

export const modelProfileSchema=z.object({model:z.string().trim().min(1).optional(),effort:z.union([z.string().trim().min(1),z.number().finite().nonnegative()]).optional()});
export const modelProfileEffortJson={type:['string','number'],minimum:0};
export const codexProfileSchema=modelProfileSchema.extend({serviceTier:z.string().min(1).optional()});
export const partnerProfileAction=z.enum(['get','set','reset','keep','restore','replace']).default('get');
export const PARTNER_PROFILE_TOOL={name:'partner_profile',description:'view/change model + effort of a background member (target_member_id when several; nxbridge-owned bg only; user windows refused). set: model and/or effort, any value host accepts (no list; strengths/cost: partner skill). never interrupts: busy -> pending, applied at idle. result = effective (host-reported) + requested + status + delivery_held. host rejects -> member keeps current profile; pending or mismatched settings never block delivery. model switch resets its prompt cache -> switch only for real reason. claude native bg: live change unsupported -> set profile when creating a new bg member (Claude child effort is passed to its native host). replace: only when the user explicitly asks to change a default background Claude\'s model and/or effort. Starts a NEW session with no prior context; the old one retires once the new is ready. User confirms in a native form. reset: drop member choice, live profile kept. global defaults: config propose (user confirms). '+TAKEOVER_PERMISSION_TOOL_TEXT,inputSchema:{type:'object' as const,properties:{target_member_id:{type:'string'},action:{type:'string',enum:partnerProfileAction.unwrap().options},change_id:{type:'string'},model:{type:'string'},effort:modelProfileEffortJson},additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}};
export interface PartnerProfileIntent {
  requested:ModelProfile;source:'defaults'|'explicit';status:'pending'|'applied'|'failed'|'unknown';
  at:number;sessionId?:string;capture?:boolean;captureEffort?:false;explicitFields?:ProfileField[];sources?:ProfileSources;context?:string;failedAt?:number;blocked?:boolean;resolved?:ModelProfile;error?:{code:string;message:string};warnings?:string[];
  unavailableRecommendations?:RecommendedProfileField[];
  inheritedEffort?:boolean;
  catalogMiss?:boolean;
  observedModel?:{model:string;sessionId:string;source?:ProfileSources['model']};
  effectiveAtRequest?:ProfileObservation;
  authorization?:{roomId:string;membershipId:string;issuer?:{id:string;membershipId:string}};

  lastApplied?:Omit<PartnerProfileIntent,'lastApplied'|'authorization'|'submitting'>;
  submitting?:true;
}
function confirmed(intent:PartnerProfileIntent){
  delete intent.lastApplied;delete intent.authorization;delete intent.submitting;
  return intent;
}
const family='partnerProfile';
const key=(peer:Peer)=>family+':'+peer.id;
type ProfileObservation={model?:string|null;effort?:string|number|null;serviceTier?:string|null};
export const profileMatches=(wanted:ModelProfile,actual:ProfileObservation)=>profileFields.every(field=>wanted[field]===undefined||(field==='serviceTier'?sameServiceTier(wanted.serviceTier,actual.serviceTier):wanted[field]===actual[field]));

const verificationProfile=(peer:Peer,wanted:ModelProfile)=>peer.host==='codex'?{model:wanted.model,effort:wanted.effort}:wanted;

const retainsVerification=(peer:Peer,intent:PartnerProfileIntent)=>peer.host==='codex'&&intent.requested.serviceTier!==undefined&&intent.context!==undefined;
export const hasProfile=(profile:ModelProfile)=>profileFields.some(field=>profile[field]!==undefined);
const rejected=(code:string)=>['-32600','-32601','-32602','profile_change_unsupported','claude_control_rejected'].includes(code);
type ProfileChoices=ReturnType<AgyAdapter['profileChoices']>;
const missingOption=(intent:PartnerProfileIntent)=>intent.error?.code==='agy_profile_unsupported'&&
  (intent.catalogMiss||intent.error.message==='AGY 当前会话未提供所请求的模型设置。');
function failureText(peer:Peer,intent:PartnerProfileIntent,effective:ProfileObservation,choices:ProfileChoices){
  const describe=(value:ProfileObservation,labels:string[])=>profileFields.flatMap((field,index)=>{
    if(value[field]==null)return [];
    const text=redactDiagnosticText(String(value[field])).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ').slice(0,120);
    return [labels[index]?labels[index]+' '+text:text];
  });
  const zh=['','推理强度','服务档位'],en=['model','effort','tier'];
  const code=intent.error?.code??'',host=hostLabel(peer.host);
  const [why,reason]=missingOption(intent)?
    choices?.issue==='ambiguous'?['有几个选项都对得上','Multiple options match']:
    choices?.issue==='conflict'?['模型名称里的推理强度与单独指定的强度不一致','Conflicting effort settings']:
    ['这个会话里没有对应的选项','No matching option in this session']:
    code==='agy_profile_unapplied'?['实际设置与请求不符','The host reported a different setting']:
    code==='agy_profile_unsupported'||rejected(code)?[host+' 拒绝了这个设置','The host rejected these settings']:[];
  const wanted=describe(intent.requested,zh).join('，'),current=describe(effective,zh).join('，');
  const options=choices?[choices.model.length?choices.model.join(' / '):'',choices.effort.length?choices.effort.join(' / '):'']:[];
  const available=(labels:string[])=>options.flatMap((list,i)=>list?[labels[i]+' '+list]:[]);
  return {
    zh:(why?`没能换成 ${wanted}，${why}。`:`没能确认是否已换成 ${wanted}。`)+
      (current?`现在显示的是 ${current}`:'当前设置还不清楚')+'，消息照常收发。'+
      (options.some(Boolean)?'可选'+available(['模型','推理强度']).join('，')+'。':''),
    en:`Requested ${describe(intent.requested,en).join(', ')}. Host reports ${describe(effective,en).join(', ')||'unknown'}. ${reason??'The host did not confirm the change'}. Delivery continues. `+
      (options.some(Boolean)?'Available options include '+available(en).join(', ')+'.':'Check available settings before changing.'),
  };
}
const verificationMessage=(peer:Peer)=>`后台成员实际用的模型或推理强度和所选的不一致，消息继续投递。运行 nxbridge status 核对，或用 nxbridge partner-profile ${peer.host} --reset 清除这个成员的单独选择。`;
export function profileChangeFailure(error:unknown,submitted:boolean,accepted=false):DeliveryError{
  const failure=error as {code?:unknown;phase?:string;uncertain?:boolean},code=String(failure.code??'profile_change_failed');

  const uncertain=submitted&&(accepted||failure.uncertain===true||failure.phase==='enqueue'||failure.phase!=='prepare'&&!rejected(code));
  return Object.assign(new DeliveryError(code,describeError(error),uncertain),{phase:uncertain?'enqueue':'prepare'});
}


export class PartnerProfiles {
  constructor(private store:Store,private home:string,private config:BridgeConfig,
    private choices?:(peer:Peer,intent:PartnerProfileIntent)=>ProfileChoices){}
  intent(peer:Peer):PartnerProfileIntent|undefined{
    const saved=this.store.setting<PartnerProfileIntent>(key(peer))??undefined;
    if(saved?.status==='failed'&&peer.host==='agy'&&saved.error?.code==='agy_profile_unverified'){
      const intent:PartnerProfileIntent={...saved,status:'unknown',blocked:false,failedAt:undefined};
      this.store.setSetting(key(peer),intent);return intent;
    }
    return saved;
  }
  warnings():string[]{
    return this.store.settingKeys(family).flatMap(name=>{
      const peer=this.store.getPeer(name.slice(family.length+1));
      const warnings=peer&&this.intent(peer)?.warnings;
      return peer&&warnings?.length&&!this.store.departedBackground(peer)?warnings.map(warning=>`${peer.id}：${warning}`):[];
    });
  }
  requested(peer:Peer):ModelProfile{return this.intent(peer)?.requested??{};}

  effectiveModelSource(peer:Peer):ProfileSources['model']{
    if(!peer.model||!peer.sessionId)return;
    const intent=this.intent(peer),observed=intent?.observedModel;
    if(observed?.sessionId===peer.sessionId&&observed.model===peer.model)return observed.source;

    if(intent?.status==='applied'&&intent.sessionId===peer.sessionId&&(intent.resolved??intent.requested).model===peer.model)
      return intent.sources?.model??(intent.source==='explicit'?'explicit':undefined);
  }

  modelSelectionProtected(peer:Peer):boolean{
    const intent=this.intent(peer),source=intent?.sources?.model??(intent?.source==='explicit'?'explicit':undefined);
    return !!intent?.requested.model&&!!source&&['explicit','config','frozen'].includes(source);
  }
  private rememberObservedModel(peer:Peer,intent:PartnerProfileIntent,model:string):boolean{
    if(!peer.sessionId)return false;
    const expected=intent.resolved??intent.requested,previous=intent.observedModel,unavailable=intent.unavailableRecommendations?.includes('model');
    const source=previous?.model===model&&previous.sessionId===peer.sessionId&&previous.source!==undefined?previous.source:
      (expected.model===model||intent.requested.model===model)&&!unavailable?(intent.sources?.model??(intent.source==='explicit'?'explicit':undefined)):
      intent.source==='defaults'&&(intent.requested.model===undefined||unavailable)?'host':undefined;
    if(previous?.model===model&&previous.sessionId===peer.sessionId&&previous.source===source)return false;
    intent.observedModel={model,sessionId:peer.sessionId,...(source?{source}:{})};return true;
  }

  modelObserved(peer:Peer,model:string|null|undefined):void{
    const intent=this.intent(peer);
    if(intent?.status==='unknown'&&peer.host==='agy')return this.observed(peer,{model,effort:peer.effort});
    if(intent&&peer.owner==='nxbridge'&&model&&this.rememberObservedModel(peer,intent,model))this.store.setSetting(key(peer),intent);
  }
  launchError(peer:Peer,error:unknown):unknown{
    const intent=this.intent(peer),model=intent?.requested.model;
    if(peer.sessionId||intent?.sources?.model!=='recommended'||!model)return error;
    const failure=error as {code?:unknown;exitCode?:number},native=hostControlResult(error);
    const text=String(native?.code===1?native.stderr:describeError(error)).trim();
    if(peer.host==='codex'&&/service[_ -]?tier/i.test(text))return error;
    const explicit=['model_not_found','model_not_available','model_not_supported'].includes(String(failure.code));
    const nativeRejected=failure.exitCode===1||String(failure.code)==='-32602';
    const reason=text.split(/\r?\n/).find(line=>line.includes(model)&&/\b(?:unknown model|invalid model|unsupported model|model(?:\s+.*?)?\s+(?:is\s+)?(?:not found|not available|not supported|unavailable|does not exist))\b/i.test(line));
    if(!explicit&&!(nativeRejected&&reason))return error;
    const detail=native?native.diagnostic(reason??text):reason??text;
    return new BridgeError('recommended_model_unavailable',`nxbridge 推荐的模型 ${model} 在当前模型服务里用不了（${detail.slice(0,300)}）。可以让 AI 新建时指定别的模型，或在终端运行 ${peer.host==='agy'?'nxbridge config set partners.agy.model <模型名> 改用你指定的模型':`nxbridge config set partners.${peer.host}.profile_source host 改用你自己的配置`}。`);
  }
  context(peer:Peer):string{const endpoint=this.store.endpoint(peer.id);return JSON.stringify([peer.sessionId,endpoint?.epoch,endpoint?.pid,endpoint?.procStart]);}
  clear(peer:Peer):void{this.store.setSetting(key(peer),null);}
  private authorization(peer:Peer,caller?:Peer):PartnerProfileIntent['authorization']{
    const room=this.store.cooperationFor(peer.id);

    if(!room?.membershipId)return;
    const origin=caller&&this.store.cooperationFor(caller.id);
    if(caller&&(!origin?.membershipId||origin.id!==room.id))
      throw new BridgeError('room_membership_changed','设置发起者已经离开当前房间。');
    return{roomId:room.id,membershipId:room.membershipId,
      ...(caller&&origin?.membershipId?{issuer:{id:caller.id,membershipId:origin.membershipId}}:{})};
  }
  waiting(peer:Peer,error:unknown):void{const intent=this.intent(peer);if(intent)this.store.setSetting(key(peer),{...intent,error:{code:String((error as BridgeError).code??'profile_unverified'),message:describeError(error)}});}
  initialize(peer:Peer):void{
    if(peer.owner!=='nxbridge'||peer.sessionId||this.intent(peer))return;
    const {profile:requested,sources}=resolveProfileDefaults(this.home,this.config,peer.host);
    this.store.setSetting(key(peer),{requested,sources,source:'defaults',status:'pending',authorization:this.authorization(peer),...(freezesProfile(this.config,peer.host)?{capture:true}:{}),at:Date.now()} satisfies PartnerProfileIntent);
  }
  set(peer:Peer,profile:ModelProfile,reset=false,caller?:Peer):void{
    const old=this.intent(peer),changed=profileFields.filter(field=>profile[field]!==undefined);
    const defaults=!peer.sessionId&&(reset||!old)?resolveProfileDefaults(this.home,this.config,peer.host,reset?{}:profile):{profile:reset?{}:old?.requested??{},sources:reset?{}:old?.sources??{}};
    const requested={...defaults.profile,...(reset?{}:profile)},explicitFields=reset?[]:[...new Set([...(old?.explicitFields??[]),...changed])];
    const sources:ProfileSources={...defaults.sources,...Object.fromEntries(explicitFields.map(field=>[field,'explicit']))};
    const observedModel=peer.model&&peer.sessionId?{model:peer.model,sessionId:peer.sessionId,source:this.effectiveModelSource(peer)}:old?.observedModel;
    const retained=peer.sessionId&&peer.host==='codex'&&!reset&&changed.length===1&&changed[0]==='serviceTier'&&old?.context!==undefined&&!this.needsVerification(peer,old)
      ? {context:old.context,...(old.resolved?{resolved:{...old.resolved,...profile}}:{})}:{};
    const inheritedEffort=peer.host==='agy'&&profile.model!==undefined&&profile.effort===undefined&&requested.effort!==undefined;
    const pending=hasProfile(requested),lastApplied=old?.status==='applied'?confirmed({...old}):old?.lastApplied;
    this.store.setSetting(key(peer),{requested,sources,explicitFields,...(inheritedEffort?{inheritedEffort:true}:{}),source:reset?'defaults':'explicit',
      status:pending?'pending':'applied',...(pending?{authorization:this.authorization(peer,caller),lastApplied}:{}),
      at:Math.max(Date.now(),(old?.at??0)+1),effectiveAtRequest:Object.fromEntries(profileFields.filter(field=>peer[field]!==undefined).map(field=>[field,peer[field]])),...(observedModel?{observedModel}:{}),...(peer.sessionId?{sessionId:peer.sessionId}:{}),...(!peer.sessionId&&freezesProfile(this.config,peer.host)&&!explicitFields.includes('model')?{capture:true,...(explicitFields.includes('effort')?{captureEffort:false as const}:{})}:{}),...retained} satisfies PartnerProfileIntent);
  }

  awaitingCatalog(intent:PartnerProfileIntent):boolean{
    if(intent.status!=='failed'&&intent.status!=='unknown')return false;
    return intent.catalogMiss??(intent.status==='failed'&&intent.blocked===false&&missingOption(intent));
  }
  prepareAgy(peer:Peer,intent:PartnerProfileIntent,plan:{combined?:ModelProfile;available:boolean}|undefined):boolean{
    if(intent.status!=='pending'){
      if(!plan)return false;
      if(!plan.available){
        if(!intent.catalogMiss||intent.status==='unknown')this.failed(peer,Object.assign(
          new DeliveryError('agy_profile_unsupported','AGY 当前会话未提供所请求的模型设置。'),{catalogMiss:true}));
        return false;
      }

      intent.status='unknown';intent.catalogMiss=false;intent.error=undefined;intent.failedAt=undefined;
    }else if(!plan?.combined)return true;
    if(plan?.combined){
      intent.requested=plan.combined;
      const source=intent.sources?.model??(intent.source==='explicit'?'explicit':'config');
      intent.sources={model:source,effort:source};
      if(source==='explicit')intent.explicitFields=['model','effort'];
      delete intent.inheritedEffort;
    }
    this.store.setSetting(key(peer),intent);return true;
  }
  syncConfiguration():void{
    for(const peer of this.store.peers()){const intent=this.intent(peer);if(intent?.capture&&!freezesProfile(this.config,peer.host))this.store.setSetting(key(peer),{...intent,capture:false});}
  }
  foregroundReturned(lease:Takeover,peer:Peer):void{
    const intent=this.intent(peer);
    if(lease.sessionId===peer.sessionId&&takeoverMembershipMatches(this.store,lease)&&intent?.status==='applied')
      this.store.setSetting(key(peer),{...intent,context:undefined});
  }

  adoptObserved(peer:Peer,actual:ProfileObservation,observedAt:number,readback=false,returned?:Takeover):boolean{
    const current=this.store.getPeer(peer.id),saved=current&&this.intent(current),lease=returned??this.store.setting<Takeover>('takeover:'+peer.id),endpoint=this.store.endpoint(peer.id);
    if(current?.owner!=='nxbridge'||!peer.sessionId||current.sessionId!==peer.sessionId)return false;

    if(lease&&!returned&&peer.host==='claude'&&this.store.bindings.current(peer.id)?.transitioning)return false;
    const foreground=lease?.sessionId===peer.sessionId&&!!(returned?lease.foreground:lease.verifiedNative)&&observedAt>=lease.startedAt&&
      (peer.host==='codex'?!!endpoint&&matchesRemoteCodexTakeover(this.store,lease,current,endpoint):takeoverMembershipMatches(this.store,lease));
    if(!foreground&&(lease||!saved))return false;
    const intent:PartnerProfileIntent=saved??{requested:{},source:'defaults',status:'applied',at:lease!.startedAt,sessionId:peer.sessionId};
    if(intent.sessionId!==peer.sessionId&&(intent.sessionId!==undefined||hasProfile(intent.requested))||observedAt<intent.at||observedAt===intent.at&&!readback)return false;

    const settled=intent.status==='applied'||intent.status==='failed'&&intent.error?.code==='profile_verification_failed'&&intent.context!==undefined;

    if(!foreground&&!(readback&&settled&&(intent.context===undefined||intent.context===this.context(current))))return false;

    if(foreground&&current.host==='claude'){
      const {model,effort}=runtimeProfile(current,actual);
      if(model!==current.model||effort!==current.effort)this.store.updatePeer(current.id,{model,effort});
    }
    const expected=intent.resolved??intent.requested;
    const changed=profileFields.filter(field=>{
      const value=actual[field];if(value===undefined||value===null&&field!=='effort')return false;
      if(value===null)return expected[field]!==undefined;
      return !hasProfile(expected)||!profileMatches({[field]:settled?expected[field]??peer[field]:(intent.effectiveAtRequest??peer)[field]},actual);
    });
    if(!changed.length)return false;
    const adopted=Object.fromEntries(changed.map(field=>[field,actual[field]])) as ModelProfile;
    const requested={...intent.requested,...adopted},resolved={...expected,...adopted};
    for(const field of changed)if(actual[field]===null){delete requested[field];delete resolved[field];}
    const applied=profileMatches(verificationProfile(peer,resolved),actual);
    this.store.setSetting(key(peer),{...intent,requested,resolved,sessionId:peer.sessionId,sources:{...intent.sources,...Object.fromEntries(changed.map(field=>[field,actual[field]===null?'host':'explicit']))},
      explicitFields:[...new Set([...(intent.explicitFields??[]),...changed])].filter(field=>actual[field]!==null),source:'explicit',at:Math.max(observedAt,intent.at+1),capture:false,
      ...(applied?{status:'applied',context:this.context(peer),blocked:false,failedAt:undefined,error:undefined,authorization:undefined,lastApplied:undefined,submitting:undefined}:{}),
      ...(adopted.model?{observedModel:{model:adopted.model,sessionId:peer.sessionId,source:'explicit'}}:{})} satisfies PartnerProfileIntent);
    this.store.event('partner.profile.foreground_adopted',{peerId:peer.id,sessionId:peer.sessionId,fields:changed,observedAt});return true;
  }
  observed(peer:Peer,observation?:ProfileObservation):void{
    const intent=this.intent(peer);if(!intent||peer.owner!=='nxbridge')return;
    let changed=false;
    if(intent.capture&&observation?.model){
      captureFrozenProfile(this.home,this.config,peer.host,{model:observation.model,...(intent.captureEffort!==false&&observation.effort!==undefined&&observation.effort!==null?{effort:observation.effort}:{})});
      if(intent.captureEffort===false||observation.effort!==undefined&&observation.effort!==null){intent.capture=false;changed=true;}
    }
    const expected=intent.resolved??intent.requested;
    const required=verificationProfile(peer,expected);
    if((intent.status==='pending'||intent.status==='unknown'||intent.status==='failed'&&intent.blocked)&&observation){

      const started=peer.host==='codex'&&!intent.sessionId&&!!peer.sessionId&&(hasProfile(required)||!!observation.model);
      if(profileMatches(started?required:expected,observation)){confirmed(intent);intent.status='applied';intent.resolved={...expected};intent.sessionId=peer.sessionId??undefined;intent.error=undefined;intent.blocked=false;changed=true;}
    }
    if((intent.status==='applied'||retainsVerification(peer,intent))&&hasProfile(expected)&&observation&&profileMatches(required,observation)){const context=this.context(peer);if(intent.context!==context){intent.context=context;changed=true;}}
    if(observation?.model&&this.rememberObservedModel(peer,intent,observation.model))changed=true;
    if(changed)this.store.setSetting(key(peer),intent);
  }
  applied(peer:Peer,actual:EffectiveModelProfile,verifiedAliases=false):void{
    const intent=this.intent(peer);if(!intent)return;
    const expected={...(intent.resolved??intent.requested),...(intent.requested.model!==undefined&&actual.requestedModel===intent.requested.model&&actual.model?{model:actual.model}:{})};
    const unavailable=actual.unavailableRecommendations??[];
    for(const field of unavailable)delete expected[field];

    if(verifiedAliases){
      if(expected.model!==undefined&&actual.model!==undefined)expected.model=actual.model;
      if(expected.effort!==undefined&&actual.effort!==undefined)expected.effort=actual.effort;
    }
    this.store.updatePeer(peer.id,Object.fromEntries([
      ...profileFields.filter(field=>actual[field]!==undefined).map(field=>[field,actual[field]]),
      ...unavailable.filter(field=>actual[field]===undefined).map(field=>[field,null]),
    ]));
    this.store.observeRuntimeModel(peer,actual.model??(unavailable.includes('model')?null:undefined));
    const required=verificationProfile(peer,expected),mismatch=profileFields.some(field=>actual[field]!==undefined&&actual[field]!==null&&required[field]!==undefined&&!profileMatches({[field]:required[field]},actual));
    const resolved={...expected,...Object.fromEntries(profileFields.filter(field=>actual[field]!==undefined&&actual[field]!==null).map(field=>[field,actual[field]]))};
    const observedModel=actual.model&&peer.sessionId?{model:actual.model,sessionId:peer.sessionId,source:expected.model===actual.model&&!unavailable.includes('model')?(intent.sources?.model??(intent.source==='explicit'?'explicit' as const:undefined)):'host' as const}:intent.observedModel;
    const warnings=(intent.warnings??[]).filter(warning=>warning!==verificationMessage(peer));if(mismatch)warnings.push(verificationMessage(peer));
    this.store.setSetting(key(peer),{...confirmed(intent),status:'applied',resolved,observedModel,warnings:warnings.length?warnings:undefined,sessionId:peer.sessionId??undefined,context:this.context(peer),blocked:false,failedAt:undefined,error:undefined,
      unavailableRecommendations:unavailable.length?unavailable:undefined});
    this.observed(this.store.peer(peer.id),actual);
  }
  failed(peer:Peer,error:unknown):void{
    const intent=this.intent(peer),code=String((error as BridgeError).code??'profile_change_failed');
    if(intent)delete intent.submitting;
    if(intent&&code==='profile_verification_failed'){
      this.store.setSetting(key(peer),{...confirmed(intent),status:'applied',context:this.context(peer),blocked:false,error:undefined,failedAt:undefined,
        warnings:[...new Set([...(intent.warnings??[]),verificationMessage(peer)])]});return;
    }
    const failure=error as {uncertain?:boolean;phase?:string;catalogMiss?:boolean};
    if(intent&&peer.host==='agy')intent.catalogMiss=failure.catalogMiss===true;
    if(intent?.requested.model&&failure.uncertain===true&&failure.phase!=='prepare')this.store.observeRuntimeModel(peer,null);

    if(intent&&peer.host==='agy'&&(code==='agy_profile_unverified'||failure.uncertain===true)){
      this.store.setSetting(key(peer),{...intent,status:'unknown',blocked:false,failedAt:undefined,error:{code,message:describeError(error)}});return;
    }
    if(intent)this.store.setSetting(key(peer),{...intent,status:'failed',failedAt:Date.now(),blocked:
      peer.host==='agy'&&!intent.sessionId&&hasProfile(intent.requested)||
      !!(error as {effectiveProfile?:ModelProfile}).effectiveProfile||((error as {uncertain?:boolean}).uncertain??!rejected(code)),
      error:{code,message:describeError(error)}});
  }
  pendingUpdate(peer:Peer,intent:PartnerProfileIntent):ModelProfile{
    return retainsVerification(peer,intent)?{serviceTier:intent.requested.serviceTier}:intent.requested;
  }
  needsReconciliation(peer:Peer,intent:PartnerProfileIntent):boolean{
    if(intent.submitting)return true;
    if(intent.status==='applied')return intent.context!==this.context(peer);
    return intent.status==='failed'&&(intent.blocked!==false||this.needsVerification(peer,intent));
  }
  private needsVerification(peer:Peer,intent:PartnerProfileIntent):boolean{
    const required=verificationProfile(peer,intent.resolved??intent.requested);
    if(!hasProfile(required))return false;
    if(intent.status==='applied')return intent.context!==this.context(peer);
    const retained=retainsVerification(peer,intent);
    if(intent.status==='failed'&&intent.blocked===false&&!retained)return false;
    return !retained||intent.error?.code==='profile_verification_failed'||intent.context!==this.context(peer)||!profileMatches(required,peer);
  }
  verificationPending(peer:Peer):boolean{
    if(peer.owner!=='nxbridge')return false;
    const intent=this.intent(peer);return !!intent&&intent.status!=='unknown'&&intent.error?.code!=='profile_verification_failed'&&this.needsVerification(peer,intent);
  }
  view(peer:Peer){
    const intent=this.intent(peer),fields=profileFields.filter(field=>peer[field]!==undefined);
    const legacyMismatch=intent?.error?.code==='profile_verification_failed';
    const sources=Object.fromEntries(fields.filter(field=>intent?.requested[field]===undefined).map(field=>[field,'host']));
    const notice=peer.host==='codex'&&(!intent||intent.status==='applied')?serviceTierNotice(intent?.requested.serviceTier,peer.serviceTier):undefined;
    const unavailable=intent?.unavailableRecommendations;
    const effective=Object.fromEntries(fields.map(field=>[field,peer[field]]));
    if(peer.host==='codex'&&peer.serviceTier!==undefined)effective.serviceTier=effectiveServiceTier(peer.serviceTier);
    const failure=intent?.status==='failed'&&!legacyMismatch?
      failureText(peer,intent,effective,peer.host==='agy'?this.choices?.(peer,intent):undefined):undefined;
    return{effective,sources:{...sources,...intent?.sources,...Object.fromEntries(unavailable?.map(field=>[field,'host'])??[])},
      ...(failure?{failure_text:failure,failed_at:intent!.failedAt??intent!.at}:{}),
      ...(unavailable?.length?{unavailable_recommendations:unavailable}:{}),delivery_held:false,verification_pending:this.verificationPending(peer),...(notice?{tier_notice:notice}:{}),...(intent?{requested:intent.requested,status:legacyMismatch?'applied' as const:intent.status,source:intent.source,at:intent.at,...(intent.error&&!legacyMismatch?{error:intent.error}:{}),...(legacyMismatch?{warnings:[...new Set([...(intent.warnings??[]),verificationMessage(peer)])]}:intent.warnings?.length?{warnings:intent.warnings}:{})}:{status:'host' as const})};
  }
}
