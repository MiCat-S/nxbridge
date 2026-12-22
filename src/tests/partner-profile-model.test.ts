import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {Store} from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {atomicJson} from '../shared/files.js';
import type {Endpoint,ModelProfile,Peer} from '../types.js';
import type {ProfileApplyOptions} from '../hosts/host-contract.js';
import {claudeChildFile,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {PartnerProfileCoordination} from '../broker/profiles/coordination.js';
import {Takeovers,type Takeover} from '../broker/recovery/takeover.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporary,temporaryDirectory} from './support/temporary.js';

type Profile=Required<Pick<ModelProfile,'model'|'effort'>>;
interface View {
  status:string;requested:Profile;effective:Profile;queued:boolean;submitting:boolean;evidence:boolean;code:string;
  unknownAt:number;failedAt:number;changing:boolean;verifying:boolean;deliveryHeld:boolean;
  writes:number;reads:number;sends:number;waitingForHost:boolean;awaitingAcp:boolean;generation:number;
}
const prior={model:'a',effort:'low'},desired={model:'b',effort:'high'},alias={model:'Model B',effort:'High'};
const later={model:'c',effort:'medium'},edited={model:'d',effort:'high'},empty={model:'',effort:''};
const time:Record<string,number>={ms:1,early:4999,tick:5000,quiet:300000};
type PendingWrite={
  submit:()=>void;reply:(value:ModelProfile)=>void;reject:(e:unknown)=>void;
  profile:Partial<Profile>;generation:number;worker:number;
};
type PendingRead={resolve:(value:ModelProfile|undefined)=>void;reject:(error:Error)=>void;value:Profile};


for(const [name,frames] of modelTraces<View>('partnerProfile'))test('搭档设置逐帧核对 '+name,async t=>{
  const home=temporary(t),store=new Store(':memory:');
  t.after(()=>store.close());
  const start=Date.now();
  let now=start;
  t.mock.method(Date,'now',()=>now);
  const first=frames[0]!.event,host=first==='codex'?'codex':first.startsWith('claude')?'claude':'agy';
  const issuer=store.register(registration(host==='codex'?'claude':'codex','operator'));
  const id=store.register(registration(host,'model-session',{...prior,endpoint:{
    epoch:'1',runtimeId:'1',mode:host==='codex'?'app-server':host==='agy'?'agy-acp':'claude-inbox',
    pid:process.pid,procStart:'profile',address:'profile',configHome:home}})).id;
  store.updatePeer(id,{owner:'nxbridge',state:'ready',...prior});
  const peer=()=>store.peer(id),endpoint=()=>store.endpoint(id)!;
  let room=store.rooms.create([issuer.id,id]);
  let worker=1;
  const saveWorker=()=>atomicJson(claudeChildFile(home,id),{
    version:1,peerId:id,sessionId:peer().sessionId!,cwd:peer().cwd,configHome:home,address:'child',
    phase:'active',hasSession:true,updatedAt:now,
    worker:{pid:process.pid,parentPid:process.ppid,startedAt:'worker-'+worker,name:'worker'},
  } satisfies ClaudeChildRecord);
  if(first==='claudeChild'){
    mkdirSync(path.join(home,'run'),{recursive:true});
    saveWorker();
  }
  const root={realRoot:home,rawRoot:home,dev:2n,ino:3n};
  let writes=0,reads=0,sends=0,generation=1,catalog='unique',actual:Profile=prior;
  let prepared:PendingWrite|undefined,retired:PendingWrite|undefined,wire:PendingWrite|undefined,read:PendingRead|undefined;
  let result:string|undefined,active:Promise<void>|undefined,lease:Takeover|undefined,preparing=false;
  const plan=(_peer:Peer,_endpoint:Endpoint,requested:ModelProfile)=>{
    if(catalog==='unread')return;
    if(requested.model===alias.model&&catalog!=='unique')return {available:false};
    const resolved=requested.model===alias.model?desired:requested.model==='Model D (High)'?edited:requested;
    return {available:true,resolved};
  };
  const catalogMiss=()=>Object.assign(new DeliveryError('agy_profile_unverified','设置目录尚未核实',true),
    {phase:'prepare',catalogMiss:true});
  const adapter={
    modelProfile:()=>actual,profilePlan:plan,publishedTier:async()=>undefined,
    setProfile:(_peer:Peer,ep:Endpoint,value:ModelProfile,guard:()=>void,options:ProfileApplyOptions)=>
      new Promise<ModelProfile>((reply,reject)=>{
        assert.equal(prepared??wire,undefined,'同一成员不能并发写入');
        const next=plan(peer(),ep,value);
        if(!next)throw catalogMiss();
        assert.ok(next.available&&next.resolved,'目录已确认缺项时应在调用宿主前停止');
        prepared={reply,reject,submit:()=>{guard();options.beforeSubmit!();writes++;},profile:next.resolved,generation,worker};
      }),
    readProfile:()=>new Promise<ModelProfile|undefined>((resolve,reject)=>{
      assert.equal(read,undefined);reads++;read={resolve,reject,value:actual};
    }),
  };
  const coordinator=()=>{
    const epoch={closed:false};
    const hooks={
      sealed:()=>epoch.closed,
      lifecycle:()=>({enabled:peer().enabled!==false,stopped:false,restarting:false,retiring:false,preparing:false,takingOver:!!store.setting('takeover:'+id)}),
      permissionHeld:()=>false,beginChange:()=>()=>{},pump:async()=>{},
    };
    const adapters={agy:adapter,codex:adapter,claude:adapter} as unknown as ConstructorParameters<typeof PartnerProfileCoordination>[0]['adapters'];
    return {epoch,service:new PartnerProfileCoordination({store,config:DEFAULT_CONFIG,home,adapters},hooks)};
  };
  let scope=coordinator();
  const profiles=()=>scope.service.profiles;
  profiles().set(peer(),prior,false,issuer);profiles().applied(peer(),prior);
  if(first==='legacyAlias'){
    profiles().set(peer(),alias,false,issuer);
    profiles().failed(peer(),new DeliveryError('agy_profile_unverified','原提交丢失回执',true));
    catalog='missing';actual=desired;writes=1;
  }
  const generationChanged=()=>{
    store.deactivate(id);generation++;
    store.saveEndpoint({...original,epoch:String(generation),runtimeId:String(generation),active:true});
  };
  const original=endpoint();
  const finish=async()=>{await active;active=undefined;};

  const interrupt=async()=>{
    const error=new BridgeError('session_changed','原协调器或成员资格已失效');
    if(prepared){retired=prepared;prepared.reject(error);prepared=undefined;}
    if(read){read.reject(error);read=undefined;}
    if(wire&&active)wire.reject(error);
    if(result){wire=undefined;result=undefined;}
    await finish();
  };
  function compare(event:string,expected:View){
    const current=peer(),intent=profiles().intent(current),view=profiles().view(current);
    const shown=view.status!=='host'&&!!view.requested&&Object.keys(view.requested).length>0;
    const status=shown?view.status:'';
    const waiting=projectStatus({room,members:[{member_id:id,address:id,host,name:current.name,state:current.state,
      owner:current.owner,enabled:current.enabled!==false,partner_profile:view}]},now).problems.find(p=>
      !p.quiet&&(p.code==='profile_pending'||p.code==='profile_unknown'||p.code==='AGY_PROFILE_UNKNOWN'));
    const code=view.status==='host'||lease?'':view.warnings?.length?'verification':status==='failed'&&!view.queued?
      (intent?.catalogMiss?'catalog_miss':view.error?.code):waiting?.code??'';
    const fact={
      status,requested:shown?{...empty,...view.requested}:empty,effective:{model:current.model,effort:current.effort},
      queued:view.status!=='host'&&!!view.queued,submitting:!!intent?.submitting,evidence:!!profiles().evidence(current),code,
      unknownAt:intent?.unknownAt===undefined?-1:intent.unknownAt-start,
      failedAt:intent?.failedAt===undefined?-1:intent.failedAt-start,changing:!!wire,verifying:!!read,
      deliveryHeld:view.delivery_held,writes,reads,sends,waitingForHost:preparing&&!!(read||wire||prepared),
      awaitingAcp:!!(intent?.foreground?.returned&&intent.foreground.agy),generation,
    };
    assert.deepEqual(fact,expected,event+' '+JSON.stringify(fact)+' ≠ '+JSON.stringify(expected));
    if(status==='applied'&&!store.cooperationFor(issuer.id))
      assert.equal(intent?.authorization?.issuer,undefined,'接管窗口的局部修改不能恢复原发起者的授权');
  }
  for(const {event,state} of frames){
    if(time[event])now+=time[event];
    else if(event===first){                  }
    else if(['set','setAlias','setLater','setLocal','setModel','reset'].includes(event)){
      const value=event==='set'?desired:event==='setAlias'?alias:event==='setModel'?{model:later.model}:event==='reset'?{}:later;
      if(first==='claudeNative'||peer().owner==='user')
        await assert.rejects(scope.service.command(peer(),'set',value,issuer),{code:first==='claudeNative'?'profile_change_unsupported':'process_owned_by_user'});
      else profiles().set(peer(),value,event==='reset',event==='setLocal'?undefined:issuer);
    }else if(event==='sync'){
      const task=scope.service.synchronize(id);
      if(active)assert.equal(task,active);
      active=task;
      if(first==='claudeNative'&&profiles().intent(peer())?.foreground?.returned){

        reads++;read={resolve:()=>{},reject:()=>{},value:actual};
      }
      if(!prepared&&!read&&!wire)await finish();
    }else if(event==='invoke'&&prepared){
      try{prepared.submit();wire=prepared;}
      catch(error){prepared.reject(error);await finish();}
      prepared=undefined;
    }else if(event==='lateInvoke'){
      assert.ok(retired);
      assert.throws(retired.submit,{code:'session_changed'});
    }else if(event==='preSendBusy'||event==='preflightMiss'||event==='satisfied'){
      assert.ok(prepared);
      if(event==='preSendBusy'){
        retired=prepared;
        prepared.reject(new BridgeError('session_busy','尚未发出'));
      }else if(event==='preflightMiss')prepared.reject(catalogMiss());
      else prepared.reply(actual);
      prepared=undefined;await finish();
    }else if(['mutate','partial','unchanged','reject'].includes(event)){
      assert.ok(wire);

      if(wire.generation===generation&&wire.worker===worker){
        if(event==='mutate')actual={...actual,...wire.profile};
        if(event==='partial'){assert.ok(wire.profile.model);actual={...actual,model:wire.profile.model};}
      }
      if(!active)wire=undefined;
      else result=event;
    }else if(event==='lost'){
      wire!.reject(new DeliveryError(host==='agy'?'agy_profile_unverified':'timeout','设置回执丢失',true));
      await finish();
      if(result){wire=undefined;result=undefined;}
    }else if(event==='reply'&&wire){
      if(result==='partial')wire.reject(Object.assign(new DeliveryError('agy_profile_unapplied','强度不符',false),{effectiveProfile:actual}));
      else if(result==='reject')wire.reject(new DeliveryError('rejected','宿主拒绝',false));
      else wire.reply(result==='mutate'?wire.profile:actual);
      await finish();wire=undefined;result=undefined;
    }else if(event==='read'||event==='cached'||event==='incomplete'||event==='readFailed'){
      if(read){
        if(event==='readFailed')read.reject(new Error('宿主暂时没有响应'));
        else if(event==='incomplete')read.resolve({model:read.value.model});
        else read.resolve(event==='cached'?undefined:read.value);
        await finish();read=undefined;
      }
    }else if(event==='hostMatch')actual=desired;
    else if(event==='observed')profiles().observed(store.updatePeer(id,actual),actual);
    else if(['seal','restart','handoff','upgrade'].includes(event)){
      scope.epoch.closed=true;
      await interrupt();
      if(event!=='seal')scope=coordinator();
    }else if(event==='busy'||event==='idle'||event==='turnDone')store.updatePeer(id,{state:event==='busy'?'busy':'ready'});
    else if(event==='enable'||event==='disable')store.updatePeer(id,{enabled:event==='enable'});
    else if(event==='ownerUser'){
      store.updatePeer(id,{owner:'user'});await interrupt();
    }else if(event==='archive'||event==='leave'||event==='issuerLeave'){
      if(event==='archive')store.rooms.archive(room.id);
      else store.rooms.leave(room.id,event==='leave'?id:issuer.id);

      if(!prepared)await interrupt();
    }else if(event==='issuerJoin')store.rooms.join(room.id,issuer.id);
    else if(event==='rejoin'){
      if(store.rooms.room(room.id)?.archived)room=store.rooms.create([issuer.id,id]);
      else store.rooms.join(room.id,id);
    }else if(event==='endpoint')generationChanged();
    else if(event==='reconnect'){
      const priorEndpoint=endpoint();
      store.deactivate(id);store.saveEndpoint(priorEndpoint);
    }else if(event==='worker'||event==='workerMatch'){
      worker++;saveWorker();
      actual=event==='workerMatch'?desired:prior;
    }else if(event==='missing'||event==='ambiguous'||event==='unique'||event==='unread')catalog=event;
    else if(event==='takeover'){
      const manager=new Takeovers(store);
      const agy=host==='agy'?{configHome:home,ready:true as const,bindingEpoch:'window-binding',endpointEpoch:'window'}:undefined;
      lease=manager.begin(peer(),endpoint(),undefined,undefined,undefined,undefined,agy);
      lease.verifiedNative=lease.foreground={pid:process.pid,procStart:'profile'};
      store.setSetting('takeover:'+id,lease);
      if(agy){
        store.deactivate(id);
        store.saveEndpoint({...original,mode:'agy-foreground',epoch:'window',runtimeId:'window',bindingEpoch:'window-binding'});
      }
    }else if(event==='userChange'||event==='userEffort'){
      actual=event==='userEffort'?{...actual,effort:edited.effort}:edited;
      profiles().adoptObserved(peer(),host==='agy'?{model:'Model D (High)'}:actual,now,false,undefined,root);
      if(first==='claudeNative')store.saveEndpoint({...endpoint(),nativeProfile:{model:edited.model,effective:edited,observedAt:now}});
    }else if(event==='return'){
      if(host==='agy')store.deactivate(id);
      profiles().foregroundReturned(lease!,peer());
      store.deleteSetting('takeover:'+id);lease=undefined;
    }else if(event==='resumeAcp'||event==='resumeDefaults'||event==='oldLease'||event==='foreignRoot'){
      if(event==='resumeDefaults')actual=prior;
      if(event==='resumeAcp'||event==='resumeDefaults')generationChanged();
      const marker=profiles().intent(peer())!.foreground!;
      store.setSetting('agyForegroundResume:'+id,{leaseId:event==='oldLease'?'old':marker.leaseId});
      profiles().agyResumed(peer(),{route:{memberId:id,sessionId:peer().sessionId!,roomId:room.id,
        membershipId:store.cooperationFor(id)!.membershipId!,generation:String(generation)},
        transcriptRoot:event==='foreignRoot'?{...root,ino:7n}:root});
    }else if(event==='prepare')preparing=true;
    else if(event==='dispatch'){
      if(preparing&&!wire&&!read&&!prepared){
        sends++;preparing=false;store.updatePeer(id,{state:'busy'});
      }
    }else assert.ok(['invoke','reply'].includes(event),'未处理轨迹事件 '+event);
    compare(event,state);
  }
});

test('升级时清理单独留下的 Gemini 预检记录，保留已提交和无法判定的写入凭据',t=>{
  const tmp=temporaryDirectory(),file=path.join(tmp.directory,'profiles.db');
  let store=new Store(file);
  t.after(async()=>{store.close();await tmp.cleanup();});
  const save=(session:string,flags:object)=>{
    const {id}=store.register(registration('agy',session));
    store.updatePeer(id,{owner:'nxbridge'});
    const key='partnerProfileEvidence:'+id;
    const value={requested:alias,status:'unknown',source:'explicit',at:1,sessionId:session,...flags};
    store.setSetting(key,value);
    return {key,value};
  };
  const unsent=save('preflight',{catalogMiss:true});
  const held=[save('sent',{catalogMiss:false}),save('legacy',{}),save('submitting',{catalogMiss:true,submitting:true})];
  store.close();store=new Store(file);
  assert.equal(store.setting(unsent.key),undefined);
  for(const {key,value} of held)assert.deepEqual(store.setting(key),value);
});
