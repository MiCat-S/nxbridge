import {randomUUID} from 'node:crypto';
import {lstatSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import type {AgyMemberScope,AgyNativeDecision,AgyNativeRequest,AgyPromptOrigin,AgyRoute} from '../../hosts/agy/contracts.js';
import {BridgeError} from '../../shared/errors.js';
import {atomicJson,readJson} from '../../shared/files.js';
import type {NativeFormLease,UserWindowOrigin} from '../../shared/native-user.js';
import type {Store} from '../../storage/store.js';

export interface AgyApproval {
  route:AgyRoute;
  requestKey:string;
  requestSeq?:number;
  receivedAt:number;
  kind:AgyNativeRequest['kind'];
  prompt:AgyPromptOrigin|null;
  origin?:UserWindowOrigin;
  requestId:string;
  expiresAt:number;
  lease?:NativeFormLease;
  nativeFormRequired?:true;
  decision?:'user'|'cancel';
  savedBy?:'mod'|'mcp';
  withdrawn?:true|'session_changed';
  reservation?:{commandId?:number};
}

export function sameRoute(a:AgyRoute,b:AgyRoute):boolean{
  return a.roomId===b.roomId&&a.memberId===b.memberId&&a.membershipId===b.membershipId&&
    a.generation===b.generation&&a.sessionId===b.sessionId;
}
const family=(scope:AgyMemberScope,generation:string)=>'agyNativeRequest:'+JSON.stringify([scope.roomId,scope.memberId,scope.membershipId,generation]);
export const approvalKey=(route:AgyRoute,key:string)=>family(route,route.generation)+':'+JSON.stringify(key);
export const staleApproval=()=>new BridgeError('native_request_expired','原生审批已结束或授权已改变。');
const unreadable=()=>new BridgeError('agy_native_decision_unverified','原生答复无法核验，保留原审批和提交记录。');

const transient=new WeakMap<Store,Map<string,AgyNativeDecision>>();


export class AgyApprovals {
  constructor(private store:Store,private home?:string){}

  get(route:AgyRoute,key:string):AgyApproval|undefined{
    const row=this.store.setting<AgyApproval>(approvalKey(route,key));
    if(row&&(!sameRoute(route,row.route)||row.requestKey!==key))throw staleApproval();
    return row;
  }

  rows(scope:AgyMemberScope,generation:string):AgyApproval[]{
    return this.store.settingKeys(family(scope,generation)).map(key=>{
      const row=this.store.setting<AgyApproval>(key);
      if(!row||approvalKey(row.route,row.requestKey)!==key)throw staleApproval();
      return row;
    });
  }


  byId(id:string,peerId:string):AgyApproval|undefined{
    for(const key of this.store.settingKeys('agyNativeRequest')){
      const row=this.store.setting<AgyApproval>(key);
      if(row?.requestId===id&&row.origin?.peerId===peerId&&approvalKey(row.route,row.requestKey)===key)return row;
    }
  }

  save(row:AgyApproval):void{
    this.store.setSetting(approvalKey(row.route,row.requestKey),row);
  }

  *saved(){
    for(const key of this.store.settingKeys('agyNativeRequest')){
      const row=this.store.setting<AgyApproval>(key);
      if(row?.savedBy&&row.decision==='user'&&!row.reservation&&approvalKey(row.route,row.requestKey)===key)yield row;
    }
  }

  register(request:AgyNativeRequest,origin:UserWindowOrigin|undefined,timeoutMs:number):AgyApproval{
    const {route,requestKey,requestSeq,kind,origin:prompt}=request;
    const prior=this.get(route,requestKey);
    if(prior){
      if(prior.kind!==kind||prior.requestSeq!==requestSeq||prior.prompt?.messageId!==prompt?.messageId||
        prior.prompt?.senderMemberId!==prompt?.senderMemberId||prior.prompt?.senderSessionId!==prompt?.senderSessionId)
        throw staleApproval();
      return prior;
    }
    const receivedAt=request.receivedAt??Date.now();
    const row={route,requestKey,requestSeq,receivedAt,kind,prompt,origin,requestId:randomUUID(),expiresAt:receivedAt+timeoutMs};
    this.save(row);
    return row;
  }

  private file(id:string):string{
    if(!/^[a-f0-9-]{36}$/.test(id))throw unreadable();
    return path.join(this.home!,'run','agy-decision-'+id+'.json');
  }

  decide(row:AgyApproval,decision?:AgyNativeDecision):AgyApproval{
    if(row.reservation||row.decision&&decision)throw staleApproval();
    if(decision){
      if(this.home)atomicJson(this.file(row.requestId),{requestId:row.requestId,decision});
      else{
        if(!transient.has(this.store))transient.set(this.store,new Map());
        transient.get(this.store)!.set(row.requestId,decision);
      }
    }
    const next:AgyApproval={...row,lease:undefined,decision:decision?'user':'cancel'};
    this.save(next);
    if(!decision&&row.decision==='user')this.discard(row.requestId);
    return next;
  }

  decision(row:AgyApproval):AgyNativeDecision{
    if(row.decision==='cancel')return row.kind==='permission'?{kind:'permission',outcome:'cancelled'}:{kind:'form',action:'cancel'};

    try{
      if(!this.home){
        const value=transient.get(this.store)?.get(row.requestId);
        if(value)return value;
      }else{
        const file=this.file(row.requestId),stat=lstatSync(file);
        if(!stat.isFile()||process.platform!=='win32'&&(stat.uid!==process.getuid!()||(stat.mode&0o077)!==0))throw unreadable();
        const saved=readJson<{requestId:string;decision:AgyNativeDecision}>(file);
        if(saved.requestId===row.requestId&&saved.decision.kind===row.kind)return saved.decision;
      }
    }catch{}
    throw unreadable();
  }


  discard(id:string):void{
    this.store.afterCommit('agy_decision_cleanup',()=>{
      if(!this.home){transient.get(this.store)?.delete(id);return;}
      try{unlinkSync(this.file(id));}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw unreadable();}
    });
  }

  close(row:AgyApproval):void{
    this.store.deleteSetting(approvalKey(row.route,row.requestKey));
    this.discard(row.requestId);
  }
}
