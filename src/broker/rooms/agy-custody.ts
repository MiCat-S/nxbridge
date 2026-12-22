import {isDeepStrictEqual} from 'node:util';
import type {AgyCustodyPrompt,AgyCustodySnapshot,AgyMemberScope,AgyPromptOrigin,AgyRoute} from '../../hosts/agy/contracts.js';
import {createTranscriptCursor,type AgyLaunchHookBundle,type AgyTranscriptCursor} from '../../hosts/agy/hook-bundle.js';
import {scopeKey} from '../../hosts/agy/runtime-record.js';
import {BridgeError} from '../../shared/errors.js';
import type {Store} from '../../storage/store.js';
import type {RoomDelivery} from '../../shared/room-model.js';
import {deliveryHealthKey,type RuntimeNotice} from '../health/contracts.js';
import {matchesNoticeAttempt,type RetainedNoticeAttempts} from '../health/delivery.js';
import type {MemberRuleDelivery} from './instructions.js';
import type {Live} from './agy-runtime.js';
import type {WakeReservation} from './wake-admission.js';
import {readVerifiedRoomBatch} from './batch-receipt.js';
import {closedClaimWaitMs} from '../../storage/room-past-delivery.js';

type Active=NonNullable<Live['active']>;
type Batch=Active['midturnBatches'] extends Map<string,infer T>?T:never;
type Position={file?:string;dev?:string;ino?:string;offset:number};
type ActiveSnapshot=Omit<Active,'promptCursor'|'imageScopes'|'midturnBatches'>&{
  start:Position;
  imageScopes:string[];
  midturnBatches:Batch[];
};

export interface AgyLaunchContext {
  token:string;
  hookToken?:string;
  hookBundle?:AgyLaunchHookBundle;
  pluginRevision?:string;
  launchKey:string;
  expectedSession?:string|null;
}

export interface AgyRoomCheckpoint {
  version:1;
  launch:AgyLaunchContext;
  host:AgyCustodySnapshot;
  disconnectedAt?:number;
}

export interface AgyPromptCommand {
  route:AgyRoute;
  commandId:number;
  origin?:AgyPromptOrigin;
  noticeId?:string;
  noticeAttemptId?:string;
  rules?:MemberRuleDelivery;
  active?:ActiveSnapshot;
  grant?:WakeReservation;
  reviewRevoked?:true;
  expired?:true;
  committed?:true;
}

const hostKey=(generation:string)=>'agyCustody:'+generation;
const commandKey=(generation:string)=>'agyPromptCommand:'+generation;
const changed=()=>new BridgeError('agy_holder_detached','原生连接的交接资格已经改变。');
const businessPrompt=(prompt?:AgyCustodyPrompt)=>!!(prompt?.origin||prompt?.noticeOnly);
const sameHost=(host:AgyCustodySnapshot,route:AgyRoute)=>!!host.sessionId&&route?.generation===host.generation&&
  route.sessionId===host.sessionId&&scopeKey(route)===scopeKey(host.scope);
const reservedPrompt=(command:Pick<AgyPromptCommand,'commandId'|'origin'>,startedAt=Date.now()):AgyCustodyPrompt=>
  ({id:command.commandId,origin:command.origin,noticeOnly:command.origin?undefined:true,startedAt});


function position(cursor:AgyTranscriptCursor):Position{
  return{file:cursor.file,dev:cursor.dev?.toString(),ino:cursor.ino?.toString(),offset:cursor.offset};
}

function snapshot(active:Active,start=position(active.promptCursor)):ActiveSnapshot{
  const {promptCursor,imageScopes,midturnBatches,...rest}=active;
  return{...rest,start,imageScopes:[...imageScopes],midturnBatches:[...midturnBatches.values()]};
}

export function restoreAgyCursor(command?:AgyPromptCommand,trackTurnSteps=false):AgyTranscriptCursor{
  const cursor=createTranscriptCursor({trackTurnSteps}),start=command?.active?.start;
  if(start?.file&&start.dev!==undefined&&start.ino!==undefined){
    Object.assign(cursor,{file:start.file,dev:BigInt(start.dev),ino:BigInt(start.ino),offset:start.offset});
  }
  return cursor;
}

export function restoreAgyPrompt(command:AgyPromptCommand):Active|undefined{
  if(!command.active||command.committed)return;
  const {start,imageScopes,midturnBatches,...rest}=command.active;
  const promptCursor=restoreAgyCursor(command,true);
  return{...rest,promptCursor,imageScopes:new Set(imageScopes),midturnBatches:new Map(midturnBatches.map(batch=>[batch.token.id,batch]))};
}


export class AgyRoomCustody {
  private readonly opening=new Map<string,AgyLaunchContext>();
  private readonly generations=new Map<string,AgyMemberScope>();
  private sealed=false;

  constructor(private readonly store:Store){
    for(const key of store.settingKeys('agyCustody')){
      const row=store.setting<AgyRoomCheckpoint>(key);
      if(row?.version===1&&row.host?.scope&&hostKey(row.host.generation)===key)this.generations.set(row.host.generation,row.host.scope);
    }
  }

  begin(scope:AgyMemberScope,launch:AgyLaunchContext):void{this.opening.set(scopeKey(scope),launch);}
  end(scope:AgyMemberScope):void{this.opening.delete(scopeKey(scope));}
  current():boolean{return !this.sealed;}
  seal():void{this.sealed=true;}
  has(generation:string):boolean{return this.generations.has(generation);}
  scopes(){return this.generations.entries();}
  ownsRoom(roomId:string):boolean{
    for(const scope of this.generations.values())if(scope.roomId===roomId)return true;
    return false;
  }
  read(generation:string):AgyRoomCheckpoint|undefined{return this.store.setting<AgyRoomCheckpoint>(hostKey(generation));}
  command(generation:string):AgyPromptCommand|undefined{return this.store.setting<AgyPromptCommand>(commandKey(generation));}
  launchIds():Set<string>{
    const result=new Set<string>();
    for(const generation of this.generations.keys()){
      const id=this.read(generation)?.launch.hookBundle?.launchId;
      if(id)result.add(id);
    }
    return result;
  }

  save(host:AgyCustodySnapshot):void{
    if(this.sealed)throw changed();
    const {scope,generation}=host,prior=this.read(generation);
    const launch=prior?.launch??this.opening.get(scopeKey(scope));
    if(!launch||prior&&(prior.host.generation!==generation||scopeKey(prior.host.scope)!==scopeKey(scope)||
      prior.host.sessionId&&prior.host.sessionId!==host.sessionId||prior.host.ack>host.ack))throw changed();

    const merged=this.mergePrompt(host,prior?.host.prompt);
    if(!merged)throw changed();
    this.store.setSetting(hostKey(generation),{version:1,host:{...host,prompt:merged.prompt},launch,disconnectedAt:prior?.disconnectedAt} satisfies AgyRoomCheckpoint);
    this.generations.set(generation,scope);
  }

  notice(command:AgyPromptCommand):RuntimeNotice|undefined{
    const {route,noticeId,noticeAttemptId}=command;
    if(!noticeId)return;
    const key=deliveryHealthKey(route.roomId,route.memberId);
    const anchor=this.store.setting<{notices:RuntimeNotice[]}>(key)?.notices.find(n=>n.id===noticeId);
    if(anchor?.state==='unknown'&&matchesNoticeAttempt(anchor,noticeId,noticeAttemptId))return anchor;
  }


  private verifiedBatch(command:AgyPromptCommand,item?:Batch):RoomDelivery[]|undefined{
    const {route,active,origin,noticeId,noticeAttemptId}=command,{membershipId,sessionId,generation}=route;
    const parent=active?.promptToken;
    if(!parent||origin?.messageId!==parent.anchor||active.originMessageId!==parent.anchor)return;
    const token=item?.token??parent,claims=item?.claims??active.initialClaims;
    const saved=readVerifiedRoomBatch(this.store,{membershipId,sessionId,epoch:generation,transport:'agy',
      agyKind:item?item.kind??'midturn':'prompt'},token);
    if(!saved||saved.claims.length!==claims.length)return;
    if(item){
      if(saved.agyPromptId!==parent.id)return;
    }else if(!claims.length||this.store.rooms.message(parent.anchor)?.senderId!==origin.senderMemberId||
      (saved.notices?.length??0)!==(noticeId?1:0)||saved.notices?.[0]!==noticeId||
      noticeId&&noticeAttemptId!==undefined&&saved.noticeAttempts?.[noticeId]!==noticeAttemptId)return;
    const copies:RoomDelivery[]=[];
    for(const [index,{id,claim}] of saved.claims.entries()){
      const expected=claims[index]!,copy=this.store.rooms.delivery({messageId:id,membershipId});
      if(expected.messageId!==id||expected.attempts!==claim.attempts||expected.epoch!==generation||claim.epoch!==generation||
        !copy||copy.roomId!==route.roomId||copy.peerId!==route.memberId||copy.epoch!==generation||copy.attempts!==claim.attempts)return;
      copies.push(copy);
    }
    return copies;
  }

  private mergePrompt(host:AgyCustodySnapshot,prior?:AgyCustodyPrompt,retain=false){
    const {generation,prompt}=host,command=this.command(generation);
    if(command&&(!Number.isSafeInteger(command.commandId)||command.commandId<1||!sameHost(host,command.route)))return;
    if(!command||command.committed){

      for(const candidate of [prior,prompt])if(businessPrompt(candidate)&&command?.commandId!==candidate!.id)return;
      return{prompt:businessPrompt(prompt)?undefined:prompt};
    }
    const {active,origin,noticeId,commandId}=command;
    if(active?.providerReview&&active.providerReview.sessionId!==command.route.sessionId)return;

    const reviewOnly=active&&!origin;
    if(reviewOnly){
      if(!active.providerReview||noticeId||active.promptToken||active.initialClaims.length)return;
    }else if(active?!origin||origin.messageId!==active.originMessageId:!!origin||!noticeId)return;
    for(const candidate of [prior,prompt])if(candidate&&(candidate.id!==commandId||
      !isDeepStrictEqual(candidate.origin,origin)||candidate.noticeOnly!==(origin?undefined:true)))return;
    const saved=prompt??prior;
    const claims=active&&origin&&(!saved||retain)?this.verifiedBatch(command):undefined;
    if(saved)return{command,prompt:saved,claims};

    const notice=active?undefined:this.notice(command);
    if(!claims&&!notice&&!reviewOnly)return;
    return{command,prompt:reservedPrompt(command,active?.submittedAt??notice?.claimedAt),claims};
  }

  restore(row:AgyRoomCheckpoint,retain=false){
    if(this.sealed)return;
    const merged=this.mergePrompt(row.host,undefined,retain);
    if(merged&&merged.prompt!==row.host.prompt){
      row.host.prompt=merged.prompt;
      this.store.setSetting(hostKey(row.host.generation),row);
    }
    return merged;
  }

  disconnected(generation:string,now=Date.now()):number{
    const row=this.read(generation)!;
    if(row.disconnectedAt===undefined){
      row.disconnectedAt=now;
      this.store.setSetting(hostKey(generation),row);
    }
    return row.disconnectedAt+closedClaimWaitMs;
  }

  connected(generation:string):void{
    const row=this.read(generation);
    if(row?.disconnectedAt!==undefined){
      delete row.disconnectedAt;
      this.store.setSetting(hostKey(generation),row);
    }
  }


  recoverableClaims(current:(route:AgyRoute)=>boolean,now=Date.now(),notices?:RetainedNoticeAttempts){
    const retained:{messageId:string;membershipId:string;attempts:number;epoch:string}[]=[];
    for(const generation of this.generations.keys()){
      const row=this.read(generation);
      if(row?.host.generation!==generation)continue;
      const {command,claims}=this.restore(row,true)??{};
      if(!command||command.expired||this.disconnected(generation,now)<=now||!current(command.route))continue;
      const keep=(copies:RoomDelivery[])=>{
        const held=copies.filter(copy=>copy.state==='sending'&&copy.eligibility==='ready');
        for(const {messageId,membershipId,attempts} of held)retained.push({messageId,membershipId,attempts,epoch:generation});
        return held.length===copies.length;
      };
      if(command.active){
        if(!claims)continue;
        const complete=keep(claims);
        for(const batch of command.active.midturnBatches)if(!batch.settled)keep(this.verifiedBatch(command,batch)??[]);
        if(!complete)continue;
      }
      if(command.noticeId)notices?.set(deliveryHealthKey(command.route.roomId,command.route.memberId),
        {id:command.noticeId,attemptId:command.noticeAttemptId});
    }
    return retained;
  }

  reserve(command:Omit<AgyPromptCommand,'active'>,active?:Active):void{
    if(this.sealed||!this.has(command.route.generation))throw changed();
    const prior=this.command(command.route.generation);

    if(prior&&(!prior.committed||prior.commandId>command.commandId))throw changed();
    const row=this.read(command.route.generation)!;
    if(!sameHost(row.host,command.route))throw changed();
    row.host.prompt=reservedPrompt(command,active?.submittedAt);
    this.store.setSetting(hostKey(command.route.generation),row);
    this.store.setSetting(commandKey(command.route.generation),{...command,active:active&&snapshot(active)});
  }

  update(route:AgyRoute,active:Active):void{
    if(this.sealed||!this.has(route.generation))return;
    const command=this.command(route.generation);
    if(!command?.active||command.committed||active.originMessageId!==command.active.originMessageId||
      active.promptToken?.id!==command.active.promptToken?.id)return;
    this.store.setSetting(commandKey(route.generation),{...command,active:snapshot(active,command.active.start)});
  }

  expire(command:AgyPromptCommand):void{
    this.store.setSetting(commandKey(command.route.generation),{...command,grant:undefined,expired:true});
  }

  expirable(generation:string):AgyPromptCommand|undefined{
    const command=this.command(generation),host=this.read(generation)?.host;
    if(!this.sealed&&host&&command&&!command.committed&&!command.expired&&sameHost(host,command.route))return command;
  }


  revokeReview(scope:AgyMemberScope):void{
    for(const [generation,target] of this.generations){
      if(target.membershipId!==scope.membershipId||scopeKey(target)!==scopeKey(scope))continue;
      const command=this.command(generation);
      if(command?.active&&!command.reviewRevoked)this.store.setSetting(commandKey(generation),{...command,reviewRevoked:true});
    }
  }


  commit(route:AgyRoute,commandId:number):AgyPromptCommand|undefined{
    if(this.sealed)throw changed();
    const command=this.command(route.generation);
    if(!command||commandId!==command.commandId||command.committed||
      command.route.generation!==route.generation||command.route.sessionId!==route.sessionId||scopeKey(command.route)!==scopeKey(route))return;
    this.store.setSetting(commandKey(route.generation),{route,commandId,committed:true} satisfies AgyPromptCommand);
    return command;
  }

  retire(generation:string):void{
    if(this.sealed||!this.has(generation))return;
    this.store.transaction(()=>{
      this.store.deleteSetting(commandKey(generation));
      this.store.deleteSetting(hostKey(generation));
      this.store.afterCommit('agy_custody_retired',()=>this.generations.delete(generation));
    });
  }
}
