import type {AgyHostOps,AgyMemberScope,AgyOpeningHolder,AgyOpeningReceipt} from '../../hosts/agy/contracts.js';
import {scopeKey} from '../../hosts/agy/runtime-record.js';
import {BridgeError} from '../../shared/errors.js';
import type {Store} from '../../storage/store.js';


export const agyStatusKey=(id:string)=>'agyRoomStatus:'+id;
const receiptKey=(s:AgyMemberScope)=>'agyOpeningReceipt:'+s.memberId+':'+s.membershipId;
const permitKey=(s:AgyMemberScope)=>'agyRecreation:'+s.memberId+':'+s.membershipId;
export interface AgyRecreation {
  state:'pending'|'armed';
  holder:AgyOpeningHolder;
  caller:{id:string;membershipId:string;sessionId:string|null};
}
interface Opening {memberId:string;membershipId:string;openingGeneration?:string;preparingGeneration?:string;receivedSid?:true}
const mismatch=()=>new BridgeError('agy_session_unverified','Gemini 返回的新会话和 nxbridge 的记录对不上，没有采用。');
export function agyOpeningStatus(store:Store,scope:AgyMemberScope){
  const status=store.setting<Opening>(agyStatusKey(scope.memberId));
  return status?.membershipId===scope.membershipId&&status.memberId===scope.memberId?status:undefined;
}
export function recreation(store:Store,scope:AgyMemberScope){
  const value=store.setting<AgyRecreation>(permitKey(scope));
  if(value!==undefined&&(!value?.holder||scopeKey(value.holder)!==scopeKey(scope)||
    !value.caller?.membershipId||!['pending','armed'].includes(value.state)))throw mismatch();
  return value;
}
export function saveRecreation(store:Store,scope:AgyMemberScope,value:AgyRecreation|undefined){
  if(value)store.setSetting(permitKey(scope),value);
  else store.deleteSetting(permitKey(scope));
}
export const hasAgyReceipt=(store:Store,scope:AgyMemberScope)=>store.rawSetting(receiptKey(scope))!==undefined;
export const hasRecreation=(store:Store,scope:AgyMemberScope)=>store.rawSetting(permitKey(scope))!==undefined;


export function stageAgyReceipt(store:Store,receipt:AgyOpeningReceipt):()=>void{
  const status=agyOpeningStatus(store,receipt),key=receiptKey(receipt);
  if(status?.openingGeneration!==receipt.generation)throw mismatch();
  const mark=()=>store.setSetting(agyStatusKey(receipt.memberId),{...status,receivedSid:true});
  try{
    store.transaction(()=>{
      if(hasAgyReceipt(store,receipt))throw mismatch();
      store.setSetting(key,receipt);
      mark();
    });
  }catch{

    mark();
  }
  return()=>finishAgyReceipt(store,receipt,receipt.generation,receipt);
}


function finishAgyReceipt(store:Store,scope:AgyMemberScope,generation:string,receipt?:AgyOpeningReceipt){
  store.transaction(()=>{
    const status=agyOpeningStatus(store,scope),saved=store.setting<AgyOpeningReceipt>(receiptKey(scope));
    if(status?.openingGeneration!==generation||saved!==undefined&&(!receipt||!saved||
      scopeKey(saved)!==scopeKey(receipt)||saved.generation!==generation||saved.sessionId!==receipt.sessionId||
      saved.process?.pid!==receipt.process.pid||saved.process.startedAt!==receipt.process.startedAt||
      saved.process.generationFormat!==receipt.process.generationFormat))throw mismatch();
    if(saved)store.deleteSetting(receiptKey(scope));
    if(status.receivedSid)store.setSetting(agyStatusKey(scope.memberId),{...status,receivedSid:undefined});
    if(recreation(store,scope))saveRecreation(store,scope,undefined);
    store.rooms.recordSettlement(scope.membershipId);
  });
}


export function restoreAgyReceipt(store:Store,adapter:Partial<Pick<AgyHostOps,'restoreReceipt'|'ownedSession'|'openingGeneration'>>,scope:AgyMemberScope){
  const saved=store.setting<AgyOpeningReceipt>(receiptKey(scope)),status=agyOpeningStatus(store,scope);
  if(saved!==undefined){
    const expected=store.getPeer(scope.memberId)?.sessionId;
    if(!saved||scopeKey(saved)!==scopeKey(scope)||typeof saved.sessionId!=='string'||!saved.sessionId||expected&&expected!==saved.sessionId||
      !status?.receivedSid||status.openingGeneration!==saved.generation||!adapter.restoreReceipt)throw mismatch();
    adapter.restoreReceipt(saved);
    finishAgyReceipt(store,scope,saved.generation,saved);
    return saved.sessionId;
  }
  const sessionId=adapter.ownedSession?.(scope);
  if(!sessionId)return;
  const permit=recreation(store,scope);
  if(status?.receivedSid||permit){
    const generation=status?.openingGeneration,expected=store.getPeer(scope.memberId)?.sessionId;
    if(!generation||generation!==adapter.openingGeneration?.(scope)||expected&&expected!==sessionId)throw mismatch();
    if(permit){
      if(!adapter.restoreReceipt||permit.holder.generation!==generation)throw mismatch();
      adapter.restoreReceipt({...permit.holder,sessionId});
    }
    finishAgyReceipt(store,scope,generation);
  }
  return sessionId;
}
