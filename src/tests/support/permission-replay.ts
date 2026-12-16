import {randomUUID} from 'node:crypto';
import path from 'node:path';
import type {TestContext} from 'node:test';
import {DeliveryHealth} from '../../broker/health/delivery.js';
import {TakeoverPermissions} from '../../broker/recovery/takeover-permission.js';
import type {PermissionState} from '../../broker/recovery/takeover-permission-state.js';
import type {Takeover} from '../../broker/recovery/takeover.js';
import {takeoverRestoreUnavailable} from '../../hosts/codex/codex-takeover-permission.js';
import type {TakeoverPermissionEvidence as Evidence} from '../../hosts/takeover-permission.js';
import {BridgeError,DeliveryError} from '../../shared/errors.js';
import {Store} from '../../storage/store.js';
import {registration} from './registration.js';

export const start=420_000_000;
interface Restore {
  guard:()=>void;writeAhead:()=>void;send:()=>void;received:(error?:string)=>void;
  resolve:(evidence:Evidence)=>void;reject:(error:Error)=>void;
}


export function permissionReplay(t:TestContext,room=false){
  t.mock.timers.enable({apis:['Date'],now:start});
  const store=new Store(':memory:'),delivery=new DeliveryHealth(store);
  t.after(()=>store.close());
  const recipient=store.register(registration('claude','recipient')),member=store.register(registration('codex','member'));
  const other=store.register(registration('agy','other')),id=member.id,key='takeoverPermission:'+id;
  const pair=store.pair(recipient.id,id),peer=()=>store.peer(id),caller=()=>store.peer(recipient.id);
  const promote=()=>store.rooms.promotePair(pair.id,other.id,store.rooms.room(pair.id)!.revision);
  if(room)promote();
  store.updatePeer(id,{owner:'nxbridge',state:'ready'});
  const enqueue=t.mock.method(delivery,'enqueue'),settle=t.mock.method(store.rooms,'recordSettlement');
  const saved=()=>store.setting<PermissionState>(key);
  let current:Evidence={sessionId:member.sessionId!,file:path.resolve('history.jsonl'),offset:10,cwd:process.cwd(),roots:[process.cwd()],
    policy:{approval:'A',reviewer:'user',active:null,sandbox:{type:'managed'}}};
  function update(policy:unknown=current.policy.approval,scope=false){
    current={...current,offset:current.offset+1,policy:{...current.policy,approval:policy},
      roots:scope?[...current.roots,'new']:current.roots};
    return current;
  }
  let window:Takeover|undefined,observed:Evidence|undefined,reply:Evidence|undefined;
  let pending:Restore|undefined,work:Promise<void>|undefined,receipt:Restore['received']|undefined;
  let orderGuard:(()=>void)|undefined;
  let epoch=0,route=0,writes=0,snapshots=0,ordered=false,snapshot=false,exited=false,blocked=false;
  function create(){
    const token=++epoch;
    return new TakeoverPermissions(store,delivery,{codex:{
      observe:async()=>{if(!observed)throw new BridgeError('policy_unverified','闭窗尚不可读');return observed;},
      unavailable:takeoverRestoreUnavailable,
      probeGeneration:()=>String(route),
      writerExited:async()=>exited,
      probe:async(target,_endpoint,before,guard,submitting,readOnly,_intent,order)=>{
        guard();
        if(target.sessionId!==before.sessionId)throw new BridgeError('session_changed','不能在现任会话核对旧请求');
        if(snapshot&&!readOnly){submitting();snapshots++;}
        if(ordered){order!();orderGuard=guard;}
        if(!reply)throw new BridgeError('policy_unverified','缺少完整实况');
        return reply;
      },
      restore:(_peer,_endpoint,_original,_last,guard,submit,received,_ordered,sending)=>new Promise((resolve,reject)=>{
        pending={guard,writeAhead:()=>submit({before:current,at:Date.now()}),
          send:()=>{sending!();writes++;},received:received!,resolve,reject};
      }),
    }},{active:()=>!!window,available:()=>!blocked,authorized:()=>true,occupy:()=>()=>{},stopped:()=>epoch!==token});
  }
  let permissions=create();
  const view=()=>permissions.view(peer()),hold=()=>permissions.hold(id);
  function decide(action:'restore'|'keep',change=view()?.change_id){
    if(!change)return;
    try{permissions.decide(peer(),change,action,caller());}
    catch(error){
      if(!(error instanceof BridgeError&&['permission_choice_changed','policy_changed'].includes(error.code)))throw error;
    }
  }
  async function check(){
    if(work)return;
    work=permissions.synchronize(id);
    if(!pending){await work;work=undefined;}
  }
  async function complete(value:Error|Evidence=new DeliveryError('disconnected','模拟连接中断',true)){
    if(!pending)return;
    if(value instanceof Error)pending.reject(value);else pending.resolve(value);
    pending=undefined;
    await work;work=undefined;
  }
  function writeAhead(){pending?.writeAhead();}
  async function send(){
    if(!pending)return;
    pending.send();receipt=pending.received;await complete();
  }
  async function submit(){
    await check();writeAhead();await send();
  }
  function release(){
    try{permissions.retire(id);return true;}
    catch(error){if(!(error instanceof BridgeError&&error.code==='restore_unconfirmed'))throw error;return false;}
  }
  async function restart(){
    permissions=create();await complete();
  }
  function changeRoute(){
    route++;
    const endpoint=store.endpoint(id)!;
    store.deactivate(id);
    store.saveEndpoint({...endpoint,epoch:randomUUID()});
  }
  function open(tracked=true){
    const membership=store.cooperationFor(id)!;
    const lease:Takeover={id:randomUUID(),peerId:id,pairId:membership.id,cooperationKind:membership.kind,
      membershipId:membership.membershipId,sessionId:current.sessionId,kind:'remote',startedAt:Date.now(),
      endpoint:store.endpoint(id),permissionBaseline:tracked?update():undefined};
    permissions.opened(lease,peer());
    window=lease;store.setSetting('takeover:'+id,lease);
    permissions.foregroundMayHaveOpened(lease,peer());
    return lease;
  }
  function close(policy:unknown=current.policy.approval){
    update(policy);
    if(window)permissions.returned(window,peer());
    window=undefined;store.deleteSetting('takeover:'+id);
  }
  async function read(evidence:Evidence|undefined=current){
    observed=evidence;
    try{await permissions.synchronize(id,true);}finally{observed=undefined;}
  }
  async function change(policy:unknown='B',scope=false){
    const lease=open();
    if(scope)update(undefined,true);
    close(policy);await read();return lease.id;
  }

  async function probe(order:boolean,evidence?:Evidence,active=false){
    ordered=order;reply=evidence;snapshot=active;
    try{await permissions.prepareOpen(id);}finally{ordered=false;reply=undefined;snapshot=false;}
  }

  function validOrder(){
    if(!orderGuard)return false;
    try{orderGuard();return true;}
    catch(error){if(error instanceof BridgeError)return false;throw error;}
  }
  async function writerExited(){
    exited=true;
    try{await permissions.synchronize(id);}finally{exited=false;}
  }
  function rejoin(target:string){
    if(store.rooms.membership(pair.id,target))store.rooms.leave(pair.id,target);
    store.rooms.join(pair.id,target);
  }
  return{store,pair,key,id,recipient,other,caller,peer,enqueue,settle,saved,view,hold,decide,check,complete,writeAhead,send,submit,release,
    restart,changeRoute,open,close,read,change,probe,validOrder,writerExited,promote,rejoin,update,
    permissions:()=>permissions,current:()=>current,window:()=>window,pending:()=>pending,receipt:()=>receipt,
    writes:()=>writes,snapshots:()=>snapshots,block:(on:boolean)=>{blocked=on;}};
}
