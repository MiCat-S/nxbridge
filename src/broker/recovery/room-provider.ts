import {randomUUID} from 'node:crypto';
import type {Store} from '../../storage/store.js';
import type {Actor,Endpoint,Peer} from '../../types.js';
import type {RpcMessage} from '../../ipc/rpc.js';
import {codexInputScope,type CodexInput} from '../health/codex-input.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';

interface Outage {
  scope:string;
  failed:string;
  ready?:true;
  readers:{membership:string;session:string}[];
}
const key=(id:string)=>'roomProvider:'+id;

type Budget={provider?:string;scope?:string};


export function saveProviderBudget(store:Store,address:string,budget:Budget){
  const name='providerRetries:'+address,prior=store.setting<Budget>(name);
  if(prior&&(prior.provider!==budget.provider||prior.scope!==budget.scope)){
    store.transaction(()=>{
      store.setSetting('roomProviderEpoch:'+address,randomUUID());
      store.setSetting(name,budget);
    });
  }else store.setSetting(name,budget);
}

export function codexProviderScope(store:Store,endpoint:Endpoint){
  const budget=store.setting<Budget>('providerRetries:'+endpoint.address);
  if(endpoint.mode==='app-server'&&endpoint.configHome&&budget?.provider&&budget.scope)
    return JSON.stringify([budget.provider,budget.scope,store.setting('roomProviderEpoch:'+endpoint.address)]);
}

function codexScope(store:Store,peer:Peer,endpoint:Endpoint,provider:string){
  return JSON.stringify([codexInputScope(store,peer,endpoint),provider]);
}

export function agyProviderScope(store:Store,peer:Peer,generation?:string){
  const endpoint=currentMemberEndpoint(store,peer),member=store.cooperationFor(peer.id);
  if(!peer.model||member?.kind!=='room'||endpoint?.mode!=='agy-acp'||!endpoint.runtimeId||
    endpoint.runtimeId!==endpoint.epoch||generation&&generation!==endpoint.runtimeId)return;
  return JSON.stringify([member.id,member.membershipId,peer.sessionId,endpoint.runtimeId,endpoint.deliveryRevision,
    peer.model,store.rawSetting('memberHookBoundary:'+peer.id)]);
}

export function forgetRoomProvider(store:Store,id:string){
  store.deleteSetting(key(id));
}


export function recordRoomProvider(store:Store,peer:Peer,scope:string,turn:string,kind:'failure'|'output'|'invalidate'){
  const name=key(peer.id),saved=store.setting<Outage>(name);
  if(kind==='failure'){
    if(saved?.scope===scope&&saved.failed===turn)return;
    const room=store.cooperationFor(peer.id);
    if(room?.kind!=='room')return;
    const readers=store.rooms.members(room.id).flatMap(member=>{
      const session=member.peerId!==peer.id&&store.getPeer(member.peerId)?.sessionId;
      return session?[{membership:member.id,session}]:[];
    });
    if(readers.length)store.setSetting(name,{scope,failed:turn,readers} satisfies Outage);
    else if(saved)store.deleteSetting(name);
  }else if(saved?.scope===scope){
    if(kind==='invalidate'){
      if(saved.ready)store.deleteSetting(name);
    }else if(!saved.ready&&saved.failed!==turn)store.setSetting(name,{...saved,ready:true});
  }
}


export function observeRoomCodexProvider(store:Store,input:CodexInput,peer:Peer,endpoint:Endpoint,message:RpcMessage){
  const p=message.params,turn=p?.turnId??p?.turn?.id;
  if(typeof turn!=='string'||!turn.trim())return;
  const retry=message.method==='error'&&p.willRetry===true;
  const failed=message.method==='turn/completed'&&p.turn?.status==='failed';
  const text=message.method==='item/completed'&&p.item?.type==='agentMessage'&&typeof p.item.text==='string'&&p.item.text.trim();
  if(!retry&&!failed&&!text)return;
  if(text&&!store.rawSetting(key(peer.id)))return;
  const opened=input.providerTurn(peer,endpoint,turn,retry);
  if(!opened||retry||opened.scope!==codexProviderScope(store,endpoint))return;
  recordRoomProvider(store,peer,codexScope(store,peer,endpoint,opened.scope),turn,failed?opened.retry?'failure':'invalidate':'output');
}


export function roomProviderStatus(store:Store,actor:Actor,view:Record<string,unknown>,
  project:(status:Record<string,unknown>)=>Record<string,unknown>){
  const notes=Array.isArray(view.notes)?view.notes:[];
  if(!view.room_id||!Array.isArray(view.members)||actor.via||!actor.memberId&&!actor.binding||notes.length>=3)return project(view);
  const viewer=view.members.find(m=>m.member_id===view.self_member_id);
  if(!viewer?.enabled||!viewer.membership_id)return project(view);
  const pending:{name:string;saved:Outage;note:{text:string}}[]=[];
  for(const member of view.members){
    if(!member.enabled||member===viewer||!['codex','agy'].includes(member.host))continue;
    const name=key(member.member_id),saved=store.setting<Outage>(name);
    if(!saved?.ready||!saved.readers.some(r=>r.membership===viewer.membership_id&&r.session===actor.sessionId))continue;
    const peer=store.peer(member.member_id);
    let scope:string|undefined;
    if(peer.host==='agy')scope=agyProviderScope(store,peer);
    else{
      const endpoint=currentMemberEndpoint(store,peer),provider=endpoint&&codexProviderScope(store,endpoint);
      if(endpoint&&provider)scope=codexScope(store,peer,endpoint,provider);
    }
    if(scope!==saved.scope)continue;
    const text=(member.address??member.name)+' produced new model output after a provider failure in the same session. Nothing was replayed. This confirms only that response.';
    pending.push({name,saved,note:{text}});
    if(notes.length+pending.length===3)break;
  }
  if(!pending.length)return project(view);
  return store.transaction(()=>{
    const result=project({...view,notes:[...notes,...pending.map(p=>p.note)]});
    if(Array.isArray(result.notes))for(const {name,saved,note} of pending){
      if(!result.notes.slice(0,3).includes(note))continue;
      const readers=saved.readers.filter(r=>r.membership!==viewer.membership_id);
      if(readers.length)store.setSetting(name,{...saved,readers});
      else store.deleteSetting(name);
    }
    return result;
  });
}
