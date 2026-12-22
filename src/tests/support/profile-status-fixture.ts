import assert from 'node:assert/strict';
import path from 'node:path';
import type {TestContext} from 'node:test';
import type {PartnerProfileCoordination} from '../../broker/profiles/coordination.js';
import {PartnerProfiles,profileChangeFailure,type PartnerProfileIntent} from '../../broker/profiles/partner-profile.js';
import type {CodexAdapter} from '../../hosts/codex/adapter.js';
import {CodexOwnedRoutes} from '../../hosts/codex/codex-owned-routes.js';
import {nativeServiceTier} from '../../hosts/codex/codex-service-tier.js';
import type {CommonHostOps,EffectiveModelProfile} from '../../hosts/host-contract.js';
import {RpcClient} from '../../ipc/rpc.js';
import {DeliveryError} from '../../shared/errors.js';
import {atomicJson} from '../../shared/files.js';
import type {ModelProfile,Peer} from '../../types.js';
import {fixture} from './broker-fixture.js';
import {registration} from './registration.js';

export const clockBase=1700000000000;
const jumps:Record<string,number>={ms:1,before:299999,five:300000,day:86400000};
const choices:Record<string,string>={initialTier:'fast',setTier:'fast',setStandard:'standard',setFlex:'flex',setCustom:'future'};


export function profileStatusFixture(t:TestContext,initial:string){
  t.mock.timers.enable({apis:['Date'],now:clockBase+1000});
  const {broker,store,c,x,codex,claude}=fixture(t);
  broker.enableRooms();
  const host=initial.startsWith('claude')?'claude':initial;
  const id=host==='codex'?x.id:host==='claude'?c.id:store.placeholder('agy',x.cwd).id;
  const subject=()=>store.peer(id),viewer=id===c.id?x:c;
  const issuer=store.register(registration('claude','issuer'));
  const unpaired=store.register(registration('claude','unpaired'));
  const outsider=store.register(registration('claude','outsider'));
  const foreign=store.updatePeer(store.register(registration('codex','foreign')).id,{owner:'nxbridge'});
  const create=()=>store.rooms.create([id,viewer.id,issuer.id]);
  let room=create(),profiles=broker.profiles;
  store.rooms.create([foreign.id,outsider.id]);
  profiles.set(foreign,{model:'外房选择'});
  profiles.applied(foreign,{model:'外房实际'});
  store.updatePeer(id,{owner:'nxbridge',state:'ready',name:'值班',sessionId:subject().sessionId??'gemini'});
  const caller=()=>store.cooperationFor(issuer.id)?.id===room.id?issuer:undefined;
  const select=(model='chosen')=>profiles.set(subject(),{model},false,caller());
  select();
  profiles.applied(subject(),{model:'chosen'});
  const capture=()=>({member:store.cooperationFor(id),issuer:store.cooperationFor(issuer.id),sid:subject().sessionId});
  let scope=capture(),observer=store.cooperationFor(viewer.id);
  let surface='roomCopy',audience='peer',bar='barReady',foreground=false,fault:string|undefined;
  const resolveActor=(peer:Peer)=>{
    const binding=store.bindings.current(peer.id);
    return {host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,callId:'status',
      ...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  };
  const key='partnerProfile:'+id;
  function legacy(record:Partial<PartnerProfileIntent>){
    store.setSetting(key,{...profiles.intent(subject()),serial:undefined,...record});
  }

  const coordination=(broker as unknown as {profileCoordination:PartnerProfileCoordination}).profileCoordination;
  let subscribe:(()=>void)|undefined;
  if(host==='codex'){
    const routes=new CodexOwnedRoutes(),rpc=new RpcClient(()=>assert.fail('补读档位不应发送原生请求'),()=>{});
    t.after(()=>rpc.close());
    subscribe=()=>routes.subscribed({peer:subject(),endpoint:store.endpoint(id)!},rpc);
    subscribe();
    codex.deliveryTurnSubscription=(peer,endpoint)=>routes.leaseIdentity({peer,endpoint},rpc);
  }

  const calls={writes:0,checks:0};
  const uncertain=async(retry:boolean)=>{
    if(host==='agy'){
      profiles.failed(subject(),new DeliveryError('agy_profile_unverified','未确认',true));return;
    }
    Object.assign(host==='codex'?codex:claude,{
      setProfile:async(_current,_endpoint,_profile,guard,options)=>{
        guard();options?.beforeSubmit?.();calls.writes++;
        throw profileChangeFailure(new DeliveryError('timeout','设置回执丢失',true),true);
      },
      readProfile:async()=>{calls.checks++;throw new DeliveryError('timeout','只读核验超时',false);},
    } satisfies Pick<CommonHostOps,'setProfile'>&{readProfile():Promise<never>});
    await coordination.synchronize(id);
    assert.deepEqual(calls,{writes:1,checks:retry?1:0});
  };

  const choose=async(request:ModelProfile,reported:EffectiveModelProfile,origin?:Peer)=>{
    const peer=subject(),previous=profiles.intent(peer);
    profiles.set(peer,request,false,origin);
    if(peer.host!=='codex'){
      assert.ok(profiles.applied(peer,reported));return;
    }
    const writes:('read'|ModelProfile)[]=[];
    Object.assign(codex,{
      readProfile:async(_peer,_endpoint,guard)=>{
        guard();writes.push('read');return{model:'live',effort:'high'};
      },
      setProfile:async(current,_endpoint,profile,guard,options)=>{
        guard();options?.beforeSubmit?.();writes.push(profile);
        return{model:current.model,...reported};
      },
    } satisfies Pick<CodexAdapter,'readProfile'|'setProfile'>);
    if(previous?.reference){
      assert.deepEqual(profiles.intent(peer)?.queued?.requested,request);
      await coordination.synchronize(id);
      assert.deepEqual(writes,['read']);
      assert.deepEqual(profiles.requested(subject()),{});
      await coordination.synchronize(id);
    }
    await coordination.synchronize(id);
    assert.deepEqual(writes,previous?.reference?['read',request]:[request]);
  };
  type TierRead={explicit:boolean;finish:(value:string|undefined)=>void};
  const pending:TierRead[]=[],reads:(TierRead&{result:Promise<unknown>})[]=[];
  Object.assign(codex,{
    publishedTier:(_peer,_endpoint,explicit)=>new Promise<string|undefined>(finish=>{pending.push({explicit,finish});}),
  } satisfies Pick<CodexAdapter,'publishedTier'>);
  const report=(value?:string)=>{
    if(value!==undefined)store.updatePeer(id,{serviceTier:value});
    profiles.observed(subject(),{serviceTier:value});
  };

  return async(event:string)=>{
    const peer=subject(),saved=profiles.intent(peer),tier=saved?.requested.serviceTier;
    if(event===initial){                   }
    else if(jumps[event])t.mock.timers.tick(jumps[event]!);
    else if(['mcp','doctor','mod','oldMod','cli','roomCopy','legacy'].includes(event))surface=event;
    else if(['barReady','barMissing','barBlocked'].includes(event))bar=event;
    else if(['peer','self','foreign','unpaired','section','global','former'].includes(event))audience=event;
    else if(choices[event]){
      if(event==='initialTier'&&tier)report();
      else await choose({serviceTier:choices[event]!},{serviceTier:null});
    }else switch(event){
      case'set':case'reset':
        if(saved?.queued)assert.ok(profiles.activateQueued(peer));
        else if(event==='reset')profiles.set(peer,{},true);
        else select('next');
        break;
      case'queueSet':case'queueReset':
        profiles.set(peer,event==='queueSet'?{model:'queued'}:{},event==='queueReset',undefined,true);
        break;
      case'warn':
        if(!saved||saved.reference)await choose({model:'chosen'},{model:'actual'},caller());
        else if(saved.status==='failed')profiles.readback(peer,{model:'actual'});
        else profiles.applied(peer,{model:'actual'});
        break;
      case'failed':profiles.failed(peer,new DeliveryError('-32602','宿主拒绝',false));break;
      case'unknown':case'retryCheck':await uncertain(event==='retryCheck');break;
      case'legacyUnknown':legacy({status:'unknown',unknownAt:undefined});break;
      case'legacyVerified':case'legacyMismatch':
        legacy({status:'failed',error:{code:'profile_verification_failed',message:'旧版核验'},failedAt:Date.now()});break;
      case'observed':case'verified':profiles.readback(peer,{model:saved!.requested.model!});break;
      case'adopt':select('adopted');profiles.applied(peer,{model:'adopted'});break;
      case'restart':case'handoff':case'upgrade':
        profiles=new PartnerProfiles(store,broker.home,broker.config);
        profiles.syncConfiguration();break;
      case'repeatTier':case'noReport':report();break;
      case'wrong':report(tier==='standard'?'priority':'default');break;
      case'unmapped':report('future');break;
      case'exact':report(nativeServiceTier(tier!));break;
      case'turnEnd':profiles.tierEnded(peer);break;
      case'startRead':case'startAuto':{
        const explicit=event==='startRead';
        const result=explicit?coordination.command(peer,'get',{}):coordination.synchronize(id);
        assert.equal(pending.length,1,'应向宿主发起一次档位查询');
        const read=pending.shift()!;
        assert.equal(read.explicit,explicit);
        reads.push({...read,result});break;
      }
      case'renewLease':assert.ok(subscribe);subscribe();break;
      case'endpoint':case'reconnect':{
        const endpoint=store.endpoint(id)!;
        store.deactivate(id);

        if(event==='reconnect')store.saveEndpoint(endpoint);
        else{
          store.saveEndpoint({...endpoint,epoch:'next-epoch'});
          subscribe?.();
          profiles.observed(subject(),{model:peer.model});
        }
        break;
      }
      case'published':case'priorPublished':case'tierAbsent':{
        const read=reads.at(event==='priorPublished'?-2:-1);
        assert.ok(read);
        read.finish(event==='tierAbsent'?undefined:'priority');await read.result;break;
      }
      case'pause':case'pauseBlocks':case'resume':
        store.updatePeer(id,{state:event==='pause'?'busy':'ready'});
        store.rooms.setPaused(room.id,event!=='resume');room=store.rooms.room(room.id)!;break;
      case'sameFault':case'otherFault':case'recovered':
        fault=event==='sameFault'?'agy_profile_unverified':event==='otherFault'?'agy_plugin_disabled':undefined;break;
      case'foreground':case'background':foreground=event==='foreground';break;
      case'pair':
        store.rooms.archive(room.id);
        room=store.rooms.room(store.pair(c.id,x.id).id)!;
        scope=capture();observer=store.cooperationFor(viewer.id);break;
      case'promote':room=store.rooms.promotePair(room.id,issuer.id,room.revision);scope=capture();break;
      case'viewerRejoin':case'lostPartner':
        store.rooms.leave(room.id,viewer.id);store.rooms.join(room.id,viewer.id);
        if(event==='lostPartner')observer=store.cooperationFor(viewer.id);
        break;
      case'refreshViewer':observer=store.cooperationFor(viewer.id);break;
      case'ownerUser':case'ownerManaged':store.updatePeer(id,{owner:event==='ownerUser'?'user':'nxbridge'});break;
      case'switch':store.updatePeer(id,{sessionId:'other-session'});subscribe?.();break;
      case'leave':case'issuerLeave':store.rooms.leave(room.id,event==='leave'?id:issuer.id);break;
      case'archive':store.rooms.archive(room.id);break;
      case'rejoin':
        if(store.rooms.room(room.id)?.archived)room=create();
        else store.rooms.join(room.id,id);
        break;
      case'current':scope=capture();observer=store.cooperationFor(viewer.id);break;
      case'freeze':
        broker.config.partnerProfiles={codex:{source:'frozen'}};
        atomicJson(path.join(broker.home,'frozen-profiles.json'),{version:0});break;
      case'configWarning':broker.config.profileWarnings=['配置提示'];break;
      case'status':case'cached':case'oldReport':case'read':case'get':break;
      default:assert.fail('没有对应的档案事件 '+event);
    }

    const current=store.membershipMatches(viewer.id,observer)&&store.membershipMatches(id,scope.member)&&
      store.membershipMatches(issuer.id,scope.issuer)&&scope.sid===subject().sessionId;
    const reader=audience==='self'?subject():audience==='foreign'?outsider:
      audience==='former'||audience==='unpaired'||!current?unpaired:viewer;
    const status=broker.status(audience==='global'||audience==='section'?undefined:resolveActor(reader)) as Record<string,any>;
    const member=audience==='section'?status.peers.find((m:Peer)=>m.id===id):
      status.members?.find((m:{member_id:string})=>m.member_id===id)??[status.self,status.partner].find(m=>m?.id===id);
    const warnings:string[]=status.capabilities?.profile_warnings??status.profile_warnings??[];
    const partner=!!member&&reader.id===viewer.id&&store.legacyPairFor(viewer.id)?.codex===id;
    const diagnostic=member?profiles.view(subject(),{diagnostics:true}).tier_diagnostic:undefined;
    return {member,room,foreground,fault,bar,surface,partner,diagnostic,warnings,foreignId:foreign.id};
  };
}
