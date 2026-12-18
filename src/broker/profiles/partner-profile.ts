import { z } from 'zod';
import type { Store } from '../../storage/store.js';
import {BridgeError,DeliveryError,describeError} from '../../shared/errors.js';
import {hostLabel,type BridgeConfig,type ModelProfile,type Peer} from '../../types.js';
import type {AgyAdapter} from '../../hosts/agy/adapter.js';
import { captureFrozenProfile, freezesProfile, profileFields, resolveProfileDefaults, type ProfileField, type ProfileSources } from './frozen-profile.js';
import { TAKEOVER_PERMISSION_TOOL_TEXT } from '../recovery/takeover-permission-copy.js';
import { effectiveServiceTier, sameServiceTier } from '../../hosts/codex/codex-service-tier.js';
import {observeTier,tierDetails,type TierReport} from './profile-tier.js';
import {changedProfile,foregroundObservation,profileReturned,resumeProfile,serialOf,type ForegroundProfile} from './profile-return.js';
import type {AgyOpenResult,AgyTranscriptRoot} from '../../hosts/agy/contracts.js';
import { hostControlResult } from '../../shared/host-control-error.js';
import type { CodexTierCheckpoint,EffectiveModelProfile,RecommendedProfileField } from '../../hosts/host-contract.js';
import type {Takeover} from '../recovery/takeover.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';

export const modelProfileSchema=z.object({model:z.string().trim().min(1).optional(),effort:z.union([z.string().trim().min(1),z.number().finite().nonnegative()]).optional()});
export const modelProfileEffortJson={type:['string','number'],minimum:0};
export const codexProfileSchema=modelProfileSchema.extend({serviceTier:z.string().min(1).optional()});
export const partnerProfileAction=z.enum(['get','set','reset','keep','restore','replace']).default('get');
export const PARTNER_PROFILE_TOOL={name:'partner_profile',description:'view/change model + effort of a background member (target_member_id when several; nxbridge-owned bg only; user windows refused). set: model and/or effort, any value host accepts (no list; strengths/cost: partner skill). never interrupts: busy -> pending, applied at idle. result = effective (host-reported) + requested + status + delivery_held. host rejects -> member keeps current profile; pending or mismatched settings never block delivery. model switch resets its prompt cache -> switch only for real reason. claude native bg: live change unsupported -> set profile when creating a new bg member (Claude child effort is passed to its native host). replace: only when the user explicitly asks to change a default background Claude\'s model and/or effort. Starts a NEW session with no prior context; the old one retires once the new is ready. User confirms in a native form. When the user asks to accept a member’s current model or effort, use action=reset with target_member_id. This clears the member choice and keeps live settings. Use keep only for permission_change. global defaults: config propose (user confirms). '+TAKEOVER_PERMISSION_TOOL_TEXT,inputSchema:{type:'object' as const,properties:{target_member_id:{type:'string'},action:{type:'string',enum:partnerProfileAction.unwrap().options},change_id:{type:'string'},model:{type:'string'},effort:modelProfileEffortJson},additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}};
export interface PartnerProfileIntent {
  requested:ModelProfile;source:'defaults'|'explicit';status:'pending'|'applied'|'failed'|'unknown';
  at:number;sessionId?:string;capture?:boolean;captureEffort?:false;explicitFields?:ProfileField[];sources?:ProfileSources;context?:string;failedAt?:number;blocked?:boolean;resolved?:ModelProfile;error?:{code:string;message:string};warnings?:string[];
  unavailableRecommendations?:RecommendedProfileField[];
  inheritedEffort?:boolean;
  catalogMiss?:boolean;
  observedModel?:{model:string;sessionId:string;source?:ProfileSources['model']};
  effectiveAtRequest?:ProfileObservation&{at?:number};
  authorization?:{roomId:string;membershipId:string;issuer?:{id:string;membershipId:string}};

  lastApplied?:ProfileChoice;
  submitting?:true;

  attemptId?:string;

  tierCheckpoint?:CodexTierCheckpoint|null;

  serial?:number;
  queued?:ProfileChoice;
  unknownAt?:number;
  reference?:true;
  tier?:TierReport;
  foreground?:ForegroundProfile;
}
type ProfileChoice=Omit<PartnerProfileIntent,'lastApplied'|'queued'|'foreground'|'submitting'|'attemptId'|'tierCheckpoint'>;
interface ProfileReading {
  expected:ModelProfile;
  resolved:boolean;
  unavailableChoice:boolean;
  matches:boolean;
  unavailable:RecommendedProfileField[];
}
function confirmed(intent:PartnerProfileIntent){
  delete intent.lastApplied;delete intent.submitting;delete intent.attemptId;delete intent.failedAt;delete intent.unknownAt;
  delete intent.catalogMiss;delete intent.error;
  return intent;
}
function reference(intent:PartnerProfileIntent):ProfileChoice|undefined{
  if(intent.status!=='applied')return intent.lastApplied;
  if(!hasProfile(intent.requested))return;
  const saved=confirmed({...intent});
  delete saved.queued;delete saved.foreground;delete saved.warnings;delete saved.context;delete saved.tier;
  delete saved.authorization;delete saved.tierCheckpoint;
  return saved;
}
const family='partnerProfile';
const key=(peer:Peer)=>family+':'+peer.id;
const evidenceKey=(peer:Peer)=>'partnerProfileEvidence:'+peer.id;
export type ProfileObservation={model?:string|null;effort?:string|number|null;serviceTier?:string|null};
export interface AgyProfilePlan {combined?:ModelProfile;resolved?:ModelProfile;available:boolean}
type AgyPlan=(peer:Peer,requested:ModelProfile,inheritedEffort?:boolean)=>AgyProfilePlan|undefined;
export const profileMatches=(wanted:ModelProfile,actual:ProfileObservation)=>profileFields.every(field=>wanted[field]===undefined||(field==='serviceTier'?sameServiceTier(wanted.serviceTier,actual.serviceTier):wanted[field]===actual[field]));

const verificationProfile=(peer:Peer,wanted:ModelProfile)=>peer.host==='codex'?{model:wanted.model,effort:wanted.effort}:wanted;

const retainsVerification=(peer:Peer,intent:PartnerProfileIntent)=>peer.host==='codex'&&intent.requested.serviceTier!==undefined&&intent.context!==undefined;
export const hasProfile=(profile:ModelProfile)=>profileFields.some(field=>profile[field]!==undefined);
const rejected=(code:string)=>['-32600','-32601','-32602','profile_change_unsupported','claude_control_rejected'].includes(code);
type ProfileChoices=ReturnType<AgyAdapter['profileChoices']>;
const unavailableChoice='Gemini 当前会话没有你选的模型设置。';
const missingOption=(intent:PartnerProfileIntent)=>intent.error?.code==='agy_profile_unsupported'&&
  (intent.catalogMiss||intent.error.message===unavailableChoice||intent.error.message==='AGY 当前会话未提供所请求的模型设置。');
function failureText(peer:Peer,intent:PartnerProfileIntent,effective:ProfileObservation,choices:ProfileChoices,different?:readonly ProfileField[]){
  const describe=(value:ProfileObservation,labels:string[])=>profileFields.flatMap((field,index)=>{
    if(value[field]==null||intent.requested[field]===undefined||different?.length&&!different.includes(field))return [];
    const text=redactDiagnosticText(String(value[field])).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ').slice(0,120);
    return [labels[index]?labels[index]+' '+text:text];
  });
  const zh=['','推理强度','服务档位'],en=['model','effort','tier'];
  const code=intent.error?.code??'',host=hostLabel(peer.host);
  const [why,reason]=missingOption(intent)?
    choices?.issue==='ambiguous'?['有几个选项都对得上','Multiple options match']:
    choices?.issue==='conflict'?['模型名称里的推理强度与单独指定的强度不一致','Conflicting effort settings']:
    ['Gemini 当前会话里没有对应的选项','No matching option in this session']:
    code==='agy_profile_unapplied'||code==='not_applied'?['实际设置和你选的不一样','The host reported a different setting']:
    code==='agy_profile_unsupported'||rejected(code)?[host+' 拒绝了这个设置','The host rejected these settings']:[];
  const wanted=describe(intent.requested,zh).join('，'),current=describe(effective,zh).join('，');
  const options=choices?[choices.model.length?choices.model.join(' / '):'',choices.effort.length?choices.effort.join(' / '):'']:[];
  const available=(labels:string[])=>options.flatMap((list,i)=>list&&(!different?.length||different.includes(profileFields[i]!)||missingOption(intent))?[labels[i]+' '+list]:[]);
  const choicesZh=available(['模型','推理强度']),choicesEn=available(en);
  return {
    zh:(why?`没能换成 ${wanted}，${why}。`:`没能确认是否已换成 ${wanted}。`)+
      (current?`现在用的是 ${current}`:'当前设置还不清楚')+'，消息照常收发。'+
      (choicesZh.length?'可选'+choicesZh.join('，')+'。':''),
    en:`Requested ${describe(intent.requested,en).join(', ')}. Host reports ${describe(effective,en).join(', ')||'unknown'}. ${reason??'The host did not confirm the change'}. Delivery continues. `+
      (choicesEn.length?'Available options include '+choicesEn.join(', ')+'.':'Check available settings before changing.'),
  };
}
const verificationMessage='实际设置和你选的不一样，消息照常收发。要换别的设置，或就用现在的，告诉 AI 一声就行。';

export function workerDeclinedProfile(error:unknown){
  const failure=error as {code?:string;phase?:string;uncertain?:boolean};
  return failure?.code==='session_busy'&&failure.phase==='prepare'&&failure.uncertain===false;
}
export function profileChangeFailure(error:unknown,submitted:boolean,accepted=false):DeliveryError{
  const failure=error as {code?:unknown;phase?:string;uncertain?:boolean},code=String(failure.code??'profile_change_failed');

  const uncertain=submitted&&(accepted||failure.uncertain===true||failure.phase==='enqueue'||failure.phase!=='prepare'&&!rejected(code));
  return Object.assign(new DeliveryError(code,describeError(error),uncertain),{phase:uncertain?'enqueue':'prepare'});
}


export class PartnerProfiles {
  constructor(private store:Store,private home:string,private config:BridgeConfig,
    private choices?:(peer:Peer,intent:PartnerProfileIntent)=>ProfileChoices,
    private plan?:AgyPlan,private readAgy?:(peer:Peer)=>ModelProfile|undefined){}
  intent(peer:Peer,migrate=false):PartnerProfileIntent|undefined{
    if(peer.owner!=='nxbridge')return;
    const saved=this.store.setting<PartnerProfileIntent>(key(peer));
    if(!saved||saved.sessionId&&saved.sessionId!==peer.sessionId)return;
    let migrated=false;

    if(peer.host==='codex'&&saved.tierCheckpoint===undefined&&(saved.submitting||saved.status==='unknown')){
      saved.tierCheckpoint=null;migrated=true;
    }
    if(saved.status==='failed'&&peer.host==='agy'&&saved.error?.code==='agy_profile_unverified'){
      saved.status='unknown';saved.blocked=false;delete saved.failedAt;migrated=true;
    }
    const now=Date.now();
    if(saved.status==='unknown'&&!(saved.unknownAt!==undefined&&saved.unknownAt>=saved.at&&saved.unknownAt<=now)){
      const stamp=this.store.settingUpdatedAt(key(peer));
      saved.unknownAt=stamp!==undefined&&stamp>=saved.at&&stamp<=now?stamp:saved.at;
      migrated=true;
    }
    const mismatch=saved.error?.code==='profile_verification_failed';
    const legacy=saved.warnings?.some(w=>w.startsWith('后台成员实际用的模型或推理强度和所选的不一致'));
    if(legacy||mismatch){

      if(saved.serial===undefined)delete saved.resolved;
      const expected=verificationProfile(peer,saved.resolved??saved.requested);
      const matched=hasProfile(expected)&&profileMatches(expected,peer);
      saved.warnings=matched?undefined:[verificationMessage];
      if(mismatch){
        confirmed(saved);saved.status='applied';saved.blocked=false;
        saved.context=matched?this.context(peer):undefined;
      }
      migrated=true;
    }
    if(migrated&&migrate)this.store.setSetting(key(peer),saved);
    return saved;
  }
  warnings(peers:readonly Peer[]=[]):string[]{
    return peers.flatMap(peer=>{
      const intent=this.intent(peer);
      return intent?.status==='applied'&&!intent.queued&&!this.store.departedBackground(peer)
        ?intent.warnings?.map(warning=>peer.id+'：'+warning)??[]:[];
    });
  }
  requested(peer:Peer):ModelProfile{
    const intent=this.intent(peer);
    return intent?.reference?{}:intent?.requested??{};
  }

  effectiveModelSource(peer:Peer):ProfileSources['model']{
    if(!peer.model||!peer.sessionId)return;
    const intent=this.intent(peer),observed=intent?.observedModel;
    if(observed?.sessionId===peer.sessionId&&observed.model===peer.model)return observed.source;

    if(intent?.status==='applied'&&intent.sessionId===peer.sessionId&&(intent.resolved??intent.requested).model===peer.model)
      return intent.sources?.model??(intent.source==='explicit'?'explicit':undefined);
  }

  modelSelectionProtected(peer:Peer):boolean{
    const saved=this.intent(peer),intent=saved?.queued??saved;
    if(intent?.reference)return false;
    const source=intent?.sources?.model??(intent?.source==='explicit'?'explicit':undefined);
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
    if(!intent||intent.submitting)return;
    if(peer.host==='agy'){

      const actual=this.readAgy?this.readAgy(peer):{model,effort:peer.effort};
      if(actual)this.observed(peer,actual);
      return;
    }
    if(model&&this.rememberObservedModel(peer,intent,model))this.store.setSetting(key(peer),intent);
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
  context(peer:Peer):string{
    const endpoint=this.store.endpoint(peer.id),room=this.store.cooperationFor(peer.id);
    return JSON.stringify([room?.id,room?.membershipId,peer.sessionId,endpoint?.mode,endpoint?.epoch,endpoint?.address,
      endpoint?.pid,endpoint?.procStart,endpoint?.runtimeId,endpoint?.bindingEpoch,endpoint?.native?.pid,endpoint?.native?.procStart]);
  }
  clear(peer:Peer):void{
    this.store.deleteSetting(key(peer));
    this.store.deleteSetting(evidenceKey(peer));
  }
  private authorization(peer:Peer,caller?:Peer):PartnerProfileIntent['authorization']{
    const room=this.store.cooperationFor(peer.id);

    if(!room?.membershipId)return;
    const origin=caller&&this.store.cooperationFor(caller.id);
    if(caller&&(!origin?.membershipId||origin.id!==room.id))
      throw new BridgeError('room_membership_changed','设置发起者已经离开当前房间。');
    return{roomId:room.id,membershipId:room.membershipId,
      ...(caller&&origin?.membershipId?{issuer:{id:caller.id,membershipId:origin.membershipId}}:{})};
  }
  waiting(peer:Peer,error:unknown):void{
    const intent=this.intent(peer);
    if(intent?.status==='pending'&&!intent.submitting)this.store.setSetting(key(peer),{...intent,
      error:{code:String((error as BridgeError).code??'profile_unverified'),message:describeError(error)}});
  }
  initialize(peer:Peer):void{
    if(peer.owner!=='nxbridge'||peer.sessionId||this.intent(peer))return;
    const {profile:requested,sources}=resolveProfileDefaults(this.home,this.config,peer.host);
    this.store.setSetting(key(peer),{requested,sources,source:'defaults',status:'pending',authorization:this.authorization(peer),
      ...(freezesProfile(this.config,peer.host)?{capture:true}:{}),at:Date.now(),serial:1} satisfies PartnerProfileIntent);
  }
  set(peer:Peer,profile:ModelProfile,reset=false,caller?:Peer,occupied=false):void{
    if(peer.owner!=='nxbridge')return;
    const current=this.intent(peer),old=current?.queued??current;
    const changed=profileFields.filter(field=>profile[field]!==undefined);
    const defaults=!peer.sessionId&&(reset||!old)?resolveProfileDefaults(this.home,this.config,peer.host,reset?{}:profile):
      {profile:reset||old?.reference?{}:old?.requested??{},sources:reset||old?.reference?{}:old?.sources??{}};
    const requested={...defaults.profile,...(reset?{}:profile)};
    const explicitFields=reset?[]:[...new Set([...(old&&!old.reference?old.explicitFields??[]:[]),...changed])];
    const sources:ProfileSources={...defaults.sources,...Object.fromEntries(explicitFields.map(field=>[field,'explicit']))};
    const observedModel=peer.model&&peer.sessionId?{model:peer.model,sessionId:peer.sessionId,source:this.effectiveModelSource(peer)}:current?.observedModel;
    const retained=peer.sessionId&&peer.host==='codex'&&!reset&&changed.length===1&&changed[0]==='serviceTier'&&!old?.reference&&
      old?.context!==undefined&&!this.needsVerification(peer,old)?{context:old.context,...(old.resolved?{resolved:{...old.resolved,...profile}}:{})}:{};
    const inheritedEffort=peer.host==='agy'&&profile.model!==undefined&&profile.effort===undefined&&requested.effort!==undefined;
    const pending=hasProfile(requested);
    const next:ProfileChoice={requested,sources,explicitFields,...(inheritedEffort?{inheritedEffort:true}:{}),source:reset?'defaults':'explicit',
      status:pending?'pending':'applied',authorization:this.authorization(peer,caller),at:Date.now(),serial:serialOf(current)+1,
      effectiveAtRequest:{model:peer.model,effort:peer.effort,serviceTier:peer.serviceTier},
      ...(observedModel?{observedModel}:{}),...(peer.sessionId?{sessionId:peer.sessionId}:{}),
      ...(!peer.sessionId&&freezesProfile(this.config,peer.host)&&!explicitFields.includes('model')?
        {capture:true,...(explicitFields.includes('effort')?{captureEffort:false as const}:{})}:{}),...retained};

    const transfer=current?.foreground?.agy&&!current.foreground.returned?{...current.foreground,serial:next.serial!,change:undefined}:undefined;
    if(current&&(occupied||current.queued||current.submitting||current.foreground?.returned||
      current.status==='unknown'&&!this.awaitingCatalog(current)||current.reference&&this.needsReconciliation(peer,current))){
      this.store.setSetting(key(peer),{...current,queued:next,foreground:transfer??current.foreground});return;
    }
    this.store.setSetting(key(peer),{...next,foreground:transfer,...(pending&&current?{lastApplied:reference(current)}:{})});
  }
  activateQueued(peer:Peer):boolean{
    const current=this.intent(peer),next=current?.queued;
    if(!current||!next||this.needsReconciliation(peer,current))return false;
    this.selectQueued(peer,current,next);
    return true;
  }
  private selectQueued(peer:Peer,current:PartnerProfileIntent,next:ProfileChoice):void{
    this.store.setSetting(key(peer),{...next,...(hasProfile(next.requested)?{lastApplied:reference(current)}:{})});
  }

  awaitingCatalog(intent:PartnerProfileIntent):boolean{
    if(intent.status!=='failed'&&intent.status!=='unknown')return false;
    return intent.catalogMiss??(intent.status==='failed'&&intent.blocked===false&&missingOption(intent));
  }
  prepareAgy(peer:Peer,intent:PartnerProfileIntent,plan:AgyProfilePlan|undefined):boolean{
    if(intent.status!=='pending'&&!plan)return false;
    if(plan&&!plan.available){
      if(!intent.catalogMiss||intent.status==='unknown')this.failed(peer,Object.assign(
        new DeliveryError('agy_profile_unsupported',unavailableChoice),{catalogMiss:true}));
      return false;
    }
    if(intent.status!=='pending'){

      intent.status='pending';intent.catalogMiss=false;delete intent.error;delete intent.failedAt;delete intent.unknownAt;
    }
    if(plan?.combined){
      intent.requested=plan.combined;
      const source=intent.sources?.model??(intent.source==='explicit'?'explicit':'config');
      intent.sources={model:source,effort:source};
      if(source==='explicit')intent.explicitFields=['model','effort'];
      delete intent.inheritedEffort;
    }
    if(plan?.resolved)intent.resolved=plan.resolved;
    return true;
  }
  syncConfiguration(starting=false):void{
    for(const peer of this.store.peers()){
      const intent=this.intent(peer,true);
      if(!intent)continue;
      if(intent.capture&&!freezesProfile(this.config,peer.host)){
        intent.capture=false;
        this.store.setSetting(key(peer),intent);
      }

      if(starting&&intent.submitting&&intent.status==='pending')this.interrupted(peer,intent);
    }
  }
  interrupted(peer:Peer,intent:PartnerProfileIntent):void{
    const code=peer.host==='agy'?'agy_profile_unverified':'profile_unverified';
    this.store.setSetting(key(peer),{...intent,status:'unknown',blocked:false,failedAt:undefined,
      submitting:peer.host==='agy'?undefined:true,unknownAt:intent.unknownAt??Math.max(Date.now(),intent.at),
      catalogMiss:undefined,warnings:undefined,error:{code,message:'设置提交后尚未核实结果，等待从当前宿主读取。'}});
  }
  retireUnsent(peer:Peer,attemptId:string,original?:Partial<PartnerProfileIntent>):void{
    const intent=this.intent(peer);
    if(intent?.submitting&&intent.attemptId===attemptId&&intent.status==='pending'){
      this.store.setSetting(key(peer),{...intent,...original,attemptId:undefined,submitting:undefined});
    }else if(this.evidence(peer)?.attemptId===attemptId){
      this.store.deleteSetting(evidenceKey(peer));
    }
  }
  private baseline(peer:Peer,at:number):PartnerProfileIntent{
    return {requested:{},source:'defaults',status:'applied',at,authorization:this.authorization(peer),sessionId:peer.sessionId??undefined};
  }
  foregroundReturned(lease:Takeover,peer:Peer):void{
    const saved=this.intent(peer);
    const marker=profileReturned(this.store,peer,lease,saved,this.context(peer));
    if(!marker)return;
    this.store.setSetting(key(peer),{...saved??this.baseline(peer,lease.startedAt),foreground:marker,context:undefined});
  }
  agyResumed(peer:Peer,open:Pick<AgyOpenResult,'route'|'transcriptRoot'>):void{
    const intent=this.intent(peer),marker=intent?.foreground;
    if(!intent||!marker?.agy||!resumeProfile(this.store,peer,open,marker))return;
    this.store.setSetting(key(peer),{...intent,foreground:{...marker,context:this.context(peer),agy:undefined}});
  }
  adoptObserved(peer:Peer,actual:ProfileObservation,observedAt:number,readback=false,returned?:Takeover,root?:AgyTranscriptRoot):boolean{
    const lease=returned??this.store.setting<Takeover>('takeover:'+peer.id);
    if(!lease||peer.owner!=='nxbridge')return false;
    const current=this.store.peer(peer.id),saved=this.intent(current);
    if(!returned&&peer.host==='claude'&&this.store.bindings.current(peer.id)?.transitioning)return false;
    const proof=foregroundObservation(this.store,current,lease,saved,actual,observedAt,root,!!returned);
    if(!proof)return false;
    const intent=saved??this.baseline(current,lease.startedAt);

    if(returned&&readback){
      this.recordActual(current,actual);
      return this.adopt(current,intent,proof,actual)===true;
    }
    if(!proof.change&&!intent.foreground&&!proof.agy)return false;
    this.store.setSetting(key(peer),{...intent,foreground:proof});
    return false;
  }
  private adopt(peer:Peer,intent:PartnerProfileIntent,marker:ForegroundProfile,actual:ProfileObservation):boolean|'unverified'{
    if(marker.serial!==serialOf(intent))return false;

    let change:ProfileObservation={...(marker.before&&changedProfile(marker.before,actual)),...marker.change};
    if(peer.host==='agy'&&marker.change){
      const plan=this.plan?.(peer,{model:change.model??undefined,effort:change.effort??undefined});

      if(!plan)return 'unverified';
      if(plan?.resolved)change=plan.resolved;
    }
    const fields=profileFields.filter(field=>change[field]!==undefined);
    if(!fields.length||!fields.every(field=>field==='serviceTier'?sameServiceTier(change.serviceTier,actual.serviceTier):
      change[field]===actual[field]))return false;
    const previous=intent.queued??(intent.reference?this.baseline(peer,marker.at):intent);
    const requested={...previous.requested},sources={...previous.sources};
    for(const field of fields){
      if(change[field]===null){delete requested[field];sources[field]='host';}
      else {Object.assign(requested,{[field]:change[field]});sources[field]='explicit';}
    }

    const resolved=previous.resolved?{...previous.resolved}:this.expected(peer,{...previous,requested},actual);
    if(previous.resolved&&resolved)for(const field of fields){
      if(change[field]===null)delete resolved[field];
      else Object.assign(resolved,{[field]:change[field]});
    }
    const pending=!resolved||!profileMatches(verificationProfile(peer,resolved),actual);

    const waiting=pending&&previous.status==='pending'&&!(previous===intent&&intent.submitting);
    const updated:PartnerProfileIntent={...previous,requested,resolved,sources,foreground:undefined,queued:undefined,
      sessionId:peer.sessionId??undefined,at:marker.at,serial:marker.serial+1,reference:undefined,
      explicitFields:[...new Set([...(previous.explicitFields??[]),...fields])].filter(field=>change[field]!==null),
      source:'explicit',capture:false,warnings:undefined,tier:undefined,context:undefined,submitting:undefined,
      attemptId:undefined,tierCheckpoint:undefined,
      authorization:waiting?previous.authorization:this.authorization(peer),lastApplied:waiting?reference(intent):undefined,
      status:waiting?'pending':'applied',failedAt:undefined,unknownAt:undefined,error:undefined,blocked:false,catalogMiss:undefined};
    if(actual.model)this.rememberObservedModel(peer,updated,actual.model);
    if(!waiting){
      updated.context=this.context(peer);
      if(pending)updated.warnings=[verificationMessage];
      observeTier(peer,updated,actual.serviceTier,Date.now());
    }
    this.store.setSetting(key(peer),updated);
    this.store.event('partner.profile.foreground_adopted',{peerId:peer.id,sessionId:peer.sessionId,fields,observedAt:marker.at});
    return true;
  }
  private expected(peer:Peer,intent:PartnerProfileIntent,actual:ProfileObservation & {requestedModel?:string}):ModelProfile|undefined{
    if(intent.resolved)return intent.resolved;
    const wanted=intent.requested;
    if(wanted.model&&actual.requestedModel===wanted.model&&actual.model)return {...wanted,model:actual.model};
    if(peer.host!=='agy'||profileMatches(wanted,actual))return wanted;
    return this.plan?.(peer,wanted,intent.inheritedEffort)?.resolved;
  }
  private recordActual(peer:Peer,actual:ProfileObservation,unavailable:readonly RecommendedProfileField[]=[]):void{
    const patch=Object.fromEntries([
      ...profileFields.filter(field=>actual[field]!==undefined&&actual[field]!==peer[field])
        .map(field=>[field,field==='serviceTier'?actual[field]:actual[field]??undefined]),
      ...unavailable.filter(field=>actual[field]===undefined).map(field=>[field,undefined]),
    ]);
    if(Object.keys(patch).length)this.store.updatePeer(peer.id,patch);
    this.store.observeRuntimeModel(peer,actual.model??(unavailable.includes('model')?null:undefined));
  }
  observed(peer:Peer,observation?:ProfileObservation):void{
    const intent=this.intent(peer);
    if(!intent||!observation||intent.submitting||intent.foreground?.returned||this.store.setting('takeover:'+peer.id))return;
    const wasApplied=intent.status==='applied';
    let changed=false;
    if(intent.capture&&observation.model){
      captureFrozenProfile(this.home,this.config,peer.host,{model:observation.model,...(intent.captureEffort!==false&&observation.effort!=null?{effort:observation.effort}:{})});
      if(intent.captureEffort===false||observation.effort!=null){intent.capture=false;changed=true;}
    }
    const expected=this.expected(peer,intent,observation);
    if(expected&&!intent.reference){
      const required=verificationProfile(peer,expected);

      const started=peer.host==='codex'&&!intent.sessionId&&!!peer.sessionId&&(hasProfile(required)||!!observation.model);
      if(intent.status!=='applied'&&profileMatches(started?required:expected,observation)){
        confirmed(intent);intent.status='applied';intent.resolved=expected;
        intent.sessionId=peer.sessionId??undefined;intent.blocked=false;changed=true;
      }
      if((intent.status==='applied'||retainsVerification(peer,intent))&&hasProfile(expected)&&profileMatches(required,observation)){
        const context=this.context(peer);
        if(intent.context!==context){intent.context=context;changed=true;}
        if(intent.warnings?.length){delete intent.warnings;changed=true;}
      }
    }
    if(observation.model&&this.rememberObservedModel(peer,intent,observation.model))changed=true;
    if(observeTier(peer,intent,observation.serviceTier,wasApplied?undefined:Date.now()))changed=true;
    if(changed)this.store.setSetting(key(peer),intent);
  }
  tierEnded(peer:Peer):void{
    if(peer.host!=='codex'||peer.owner!=='nxbridge'||this.store.setting('takeover:'+peer.id))return;
    const intent=this.intent(peer);
    if(intent?.status!=='applied'||intent.reference||intent.context!==this.context(peer)||intent.tier?.done||
      intent.tier?.saved!=null||!intent.requested.serviceTier||peer.serviceTier!=null)return;
    this.store.setSetting(key(peer),{...intent,tier:{...intent.tier,done:true}});
  }

  private recordReading(peer:Peer,intent:PartnerProfileIntent,actual:EffectiveModelProfile):ProfileReading|undefined{
    const needsCatalog=peer.host==='agy'&&!intent.resolved&&!profileMatches(intent.requested,actual);
    const catalog=needsCatalog?this.plan?.(peer,intent.requested,intent.inheritedEffort):undefined;
    const resolved=needsCatalog?catalog?.resolved:this.expected(peer,intent,actual);
    const expected={...intent.requested,...resolved};
    const unavailable=(actual.unavailableRecommendations??intent.unavailableRecommendations??[])
      .filter(field=>intent.sources?.[field]==='recommended');
    for(const field of unavailable)delete expected[field];
    const required=verificationProfile(peer,expected);
    if(profileFields.some(field=>required[field]!==undefined&&actual[field]==null))return;
    if(profileFields.every(field=>actual[field]===undefined)&&!(actual.unavailableRecommendations&&unavailable.length))return;
    this.recordActual(peer,actual,unavailable);
    return {expected,resolved:!!resolved,unavailableChoice:catalog?.available===false,matches:profileMatches(required,actual),unavailable};
  }
  applied(peer:Peer,actual:EffectiveModelProfile):boolean{
    const intent=this.intent(peer);
    if(!intent)return false;
    const reading=this.recordReading(peer,intent,actual);
    if(!reading)return false;
    this.confirmApplied(peer,intent,actual,reading);
    return true;
  }
  private confirmApplied(peer:Peer,intent:PartnerProfileIntent,actual:EffectiveModelProfile,{expected,unavailable,matches}:ProfileReading):void{
    const observedModel=actual.model&&peer.sessionId?{model:actual.model,sessionId:peer.sessionId,
      source:expected.model===actual.model&&!unavailable.includes('model')?(intent.sources?.model??(intent.source==='explicit'?'explicit' as const:undefined)):'host' as const}:intent.observedModel;

    const applied:PartnerProfileIntent={...confirmed(intent),status:'applied',resolved:expected,observedModel,
      warnings:matches?undefined:[verificationMessage],sessionId:peer.sessionId??undefined,context:this.context(peer),
      blocked:false,unavailableRecommendations:unavailable.length?unavailable:undefined};
    observeTier(peer,applied,actual.serviceTier,intent.status==='applied'?undefined:Date.now());
    this.store.setSetting(key(peer),applied);
    if(applied.capture)this.observed(this.store.peer(peer.id),actual);
  }
  evidence(peer:Peer):PartnerProfileIntent|undefined{
    return this.store.setting<PartnerProfileIntent>(evidenceKey(peer))??undefined;
  }
  tierBoundary(peer:Peer,intent:PartnerProfileIntent|undefined){
    const selected=this.evidence(peer)??intent;

    return selected?.submitting||selected?.status==='unknown'?selected.tierCheckpoint??null:selected?.tierCheckpoint;
  }

  readback(peer:Peer,actual:EffectiveModelProfile):boolean{
    const intent=this.intent(peer),evidence=this.evidence(peer);
    const selected=evidence??intent;
    if(!selected||peer.owner!=='nxbridge')return false;
    const reading=this.recordReading(peer,selected,actual);
    if(!reading)return false;
    if(evidence){
      this.store.deleteSetting(evidenceKey(peer));

      if(!intent?.reference)return true;
    }
    if(!intent)return true;
    const marker=intent.foreground;
    if(marker?.returned){
      if(marker.context===this.context(peer)){
        const outcome=this.adopt(peer,intent,marker,actual);
        if(outcome==='unverified')return false;
        if(outcome)return true;
      }
      delete intent.foreground;
    }
    const context=this.context(peer);
    if(intent.reference||!hasProfile(intent.requested)||this.awaitingCatalog(intent)){
      this.store.setSetting(key(peer),{...intent,context});return true;
    }
    if(!reading.resolved){

      if(intent.queued)this.selectQueued(peer,intent,intent.queued);
      else if(reading.unavailableChoice&&(intent.submitting||intent.status==='unknown'||intent.status==='applied')){
        this.store.setSetting(key(peer),{...intent,status:'failed',context,submitting:undefined,attemptId:undefined,warnings:undefined,
          catalogMiss:false,blocked:false,unknownAt:undefined,failedAt:Date.now(),
          error:{code:'agy_profile_unsupported',message:unavailableChoice}});
      }
      else if(marker)this.store.setSetting(key(peer),intent);
      return !!intent.queued||reading.unavailableChoice;
    }
    const {matches,expected}=reading;
    if(intent.submitting||intent.status==='unknown'){
      if(!matches){
        const code=peer.host==='agy'&&expected.model===actual.model?'agy_profile_unapplied':'not_applied';
        this.store.setSetting(key(peer),{...intent,resolved:expected,context});
        this.failed(peer,new DeliveryError(code,'实际设置和你选的不一样。',false));return true;
      }
    }else if(intent.status==='failed'&&!matches||intent.status==='pending'){

      this.store.setSetting(key(peer),{...intent,context:intent.status==='failed'?context:intent.context,attemptId:undefined,
        ...(intent.status==='failed'?{blocked:false}:{})});return true;
    }
    this.confirmApplied(peer,intent,actual,reading);
    return true;
  }
  failed(peer:Peer,error:unknown,submitted=false):void{
    const intent=this.intent(peer),code=String((error as BridgeError).code??'profile_change_failed');
    if(!intent)return;
    if(code==='profile_verification_failed'){
      this.store.setSetting(key(peer),{...confirmed(intent),status:'applied',context:this.context(peer),blocked:false,warnings:[verificationMessage]});return;
    }
    const failure=error as {uncertain?:boolean;phase?:string;catalogMiss?:boolean;effectiveProfile?:ModelProfile};
    if(peer.host==='agy')intent.catalogMiss=failure.catalogMiss===true;
    if(failure.uncertain===true&&failure.phase!=='prepare'){
      if(intent.requested.model)this.store.observeRuntimeModel(peer,null);
    }
    const unknown=failure.uncertain===true||peer.host==='agy'&&code==='agy_profile_unverified';

    if(!unknown||!submitted||peer.host==='agy')delete intent.submitting;

    if(!submitted||!unknown&&!(peer.host==='agy'&&failure.effectiveProfile))delete intent.attemptId;
    delete intent.warnings;
    const now=Math.max(Date.now(),intent.at);

    if(unknown){
      this.store.setSetting(key(peer),{...intent,status:'unknown',unknownAt:intent.unknownAt??now,blocked:false,
        failedAt:undefined,error:{code,message:describeError(error)}});return;
    }
    const blocked=failure.uncertain??!rejected(code);
    this.store.setSetting(key(peer),{...intent,status:'failed',unknownAt:undefined,context:this.context(peer),
      failedAt:intent.status==='failed'?intent.failedAt??now:now,blocked,error:{code,message:describeError(error)}});
  }
  pendingUpdate(peer:Peer,intent:PartnerProfileIntent):ModelProfile{
    return retainsVerification(peer,intent)?{serviceTier:intent.requested.serviceTier}:intent.requested;
  }
  needsReconciliation(peer:Peer,intent:PartnerProfileIntent):boolean{
    if(peer.owner!=='nxbridge')return false;
    if(intent.submitting||intent.foreground?.returned||this.evidence(peer))return true;
    if(this.awaitingCatalog(intent))return false;
    if(intent.status==='unknown')return true;
    if(!hasProfile(intent.requested))return false;
    if(intent.status==='applied')return intent.context!==this.context(peer);
    return intent.status==='failed'&&(intent.blocked!==false||intent.context!==this.context(peer));
  }
  private needsVerification(peer:Peer,intent:PartnerProfileIntent):boolean{
    const required=verificationProfile(peer,intent.resolved??intent.requested);
    if(!hasProfile(required))return false;
    if(intent.status==='applied')return !intent.warnings?.length&&!intent.reference&&intent.context!==this.context(peer);
    const retained=retainsVerification(peer,intent);
    if(intent.status==='failed'&&intent.blocked===false&&!retained)return false;
    return !retained||intent.error?.code==='profile_verification_failed'||intent.context!==this.context(peer)||!profileMatches(required,peer);
  }
  verificationPending(peer:Peer):boolean{
    if(peer.owner!=='nxbridge')return false;
    const intent=this.intent(peer);return !!intent&&intent.status!=='unknown'&&intent.error?.code!=='profile_verification_failed'&&this.needsVerification(peer,intent);
  }
  view(peer:Peer,{diagnostics=false,now=Date.now()}:{now?:number;diagnostics?:boolean}={}){
    const intent=this.store.departedBackground(peer)?undefined:this.intent(peer);
    const fields=profileFields.filter(field=>peer[field]!==undefined);
    const sources=Object.fromEntries(fields.filter(field=>intent?.requested[field]===undefined).map(field=>[field,'host']));
    const unavailable=intent?.unavailableRecommendations;
    const effective=Object.fromEntries(fields.map(field=>[field,peer[field]]));
    if(peer.host==='codex'&&peer.serviceTier!==undefined)effective.serviceTier=effectiveServiceTier(peer.serviceTier);
    const showIssue=intent&&!intent.queued&&(intent.status==='failed'||intent.warnings?.length);
    const expected=showIssue?this.expected(peer,intent,peer):undefined;
    const differing=expected?(['model','effort'] as const).filter(field=>expected[field]!==undefined&&peer[field]!==expected[field]):undefined;
    const failedFields:ProfileField[]=[...differing??[]];
    if(expected?.serviceTier!==undefined&&!sameServiceTier(expected.serviceTier,peer.serviceTier))failedFields.push('serviceTier');
    const failure=showIssue&&intent.status==='failed'?
      failureText(peer,intent,effective,peer.host==='agy'?this.choices?.(peer,intent):undefined,failedFields):undefined;
    const paused=intent?.status==='pending'&&!intent.submitting&&peer.enabled!==false&&peer.state==='ready'&&
      this.store.cooperationFor(peer.id)?.paused;
    return {effective,sources:{...sources,...intent?.sources,...Object.fromEntries(unavailable?.map(field=>[field,'host'])??[])},
      ...(failure?{failure_text:failure,failed_at:intent!.failedAt??intent!.at}:{}),
      ...(differing?.length?{differing_fields:differing}:{}),
      ...(paused?{paused_by_room:true}:{}),
      ...(unavailable?.length?{unavailable_recommendations:unavailable}:{}),delivery_held:false,
      verification_pending:!!intent&&this.verificationPending(peer),...tierDetails(peer,intent,diagnostics,now),
      ...(intent?{requested:intent.requested,status:intent.status,source:intent.source,at:intent.at,
        ...(intent.status==='unknown'?{unknown_at:intent.unknownAt}:{}),
        ...(intent.queued?{queued:true,queued_request:intent.queued.requested}:{}),
        ...(intent.error?{error:intent.error}:{}),...(showIssue&&intent.warnings?.length?{warnings:intent.warnings}:{})}:{status:'host' as const})};
  }
}
