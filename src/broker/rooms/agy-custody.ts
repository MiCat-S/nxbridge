import type {AgyCustodySnapshot,AgyMemberScope,AgyPromptOrigin,AgyRoute} from '../../hosts/agy/contracts.js';
import {createTranscriptCursor,type AgyLaunchHookBundle,type AgyTranscriptCursor} from '../../hosts/agy/hook-bundle.js';
import {scopeKey} from '../../hosts/agy/runtime-record.js';
import {BridgeError} from '../../shared/errors.js';
import type {Store} from '../../storage/store.js';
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
      if(row?.version===1)this.generations.set(row.host.generation,row.host.scope);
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
    if(!launch||prior&&(scopeKey(prior.host.scope)!==scopeKey(scope)||prior.host.ack>host.ack))throw changed();
    this.store.setSetting(hostKey(generation),{version:1,host,launch,disconnectedAt:prior?.disconnectedAt} satisfies AgyRoomCheckpoint);
    this.generations.set(generation,scope);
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


  recoverableClaims(current:(route:AgyRoute)=>boolean,now=Date.now()){
    const retained:{messageId:string;membershipId:string;attempts:number;epoch:string}[]=[];
    for(const generation of this.generations.keys()){
      const {host}=this.read(generation)!,command=this.command(generation);
      if(!command?.active||command.committed||command.expired||this.disconnected(generation,now)<=now)continue;
      const {route,active}=command,{membershipId,sessionId}=route;
      const prompt=host.prompt,token=active.promptToken;
      if(!prompt||!token||prompt.id!==command.commandId||prompt.origin?.messageId!==token.anchor||
        active.originMessageId!==token.anchor||route.generation!==generation||scopeKey(route)!==scopeKey(host.scope)||
        sessionId!==host.sessionId||!current(route))continue;
      const target={membershipId,sessionId,epoch:generation,transport:'agy' as const};
      const batches=[{token,kind:'prompt' as const,claims:active.initialClaims},...active.midturnBatches.filter(b=>!b.settled)];
      for(const item of batches){
        const kind=item.kind??'midturn';
        const saved=readVerifiedRoomBatch(this.store,{...target,agyKind:kind},item.token);
        if(!saved||kind!=='prompt'&&saved.agyPromptId!==token.id||saved.claims.length!==item.claims.length||
          !saved.claims.every(({id,claim},i)=>{
            const copy=item.claims[i]!;
            return copy.messageId===id&&copy.attempts===claim.attempts&&claim.epoch===generation&&copy.epoch===generation;
          }))continue;
        for(const {messageId,attempts} of item.claims)retained.push({messageId,membershipId,attempts,epoch:generation});
      }
    }
    return retained;
  }

  reserve(command:Omit<AgyPromptCommand,'active'>,active?:Active):void{
    if(this.sealed||!this.has(command.route.generation))throw changed();
    const prior=this.command(command.route.generation);

    if(prior&&(!prior.committed||prior.commandId>command.commandId))throw changed();
    const row=this.read(command.route.generation)!;
    row.host.prompt={id:command.commandId,origin:command.origin,noticeOnly:command.origin?undefined:true,startedAt:active?.submittedAt??Date.now()};
    this.store.setSetting(hostKey(command.route.generation),row);
    this.store.setSetting(commandKey(command.route.generation),{...command,active:active&&snapshot(active)});
  }

  update(route:AgyRoute,active:Active):void{
    if(this.sealed||!this.has(route.generation))return;
    const command=this.command(route.generation);
    if(!command?.active||command.committed||active.promptToken?.id!==command.active.promptToken?.id)return;
    this.store.setSetting(commandKey(route.generation),{...command,active:snapshot(active,command.active.start)});
  }

  expire(command:AgyPromptCommand):void{
    this.store.setSetting(commandKey(command.route.generation),{...command,grant:undefined,expired:true});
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
      command.route.sessionId!==route.sessionId||scopeKey(command.route)!==scopeKey(route))return;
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
