import {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {mkdirSync} from 'node:fs';
import {atomicJson} from '../../shared/files.js';
import {ClaudeReplacements} from '../../broker/profiles/claude-replacement.js';
import {PartnerProfiles} from '../../broker/profiles/partner-profile.js';
import {RoomCoordinator,type RoomCoordinatorPorts} from '../../broker/rooms/coordinator.js';
import {DEFAULT_CONFIG} from '../../config/defaults.js';
import {nativeOwnership,saveNativeOwnership} from '../../process/owned-native.js';
import {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import {registration} from './registration.js';
import {temporary} from './temporary.js';

export function setup(t:TestContext){
  const home=temporary(t),store=new Store(':memory:');
  mkdirSync(path.join(home,'sessions'));
  const session=(pid:number,sessionId:string,unwatched:boolean)=>atomicJson(path.join(home,'sessions',pid+'.json'),{pid,sessionId,procStart:'test',kind:'bg',unwatched});
  t.after(()=>store.close());
  const register=(peer:Peer,model:string,pid:number)=>{
    const input=registration('claude',model,{model,effort:'high'});
    Object.assign(input.endpoint,{configHome:home,pid,roomCapability:1,nativePermission:{mode:'bypassPermissions',permission:'bypass',observedAt:Date.now()},
      nativeProfile:{model,effective:{model,effort:'high'},observedAt:Date.now()}});
    const submission=nativeOwnership(home,peer.id);
    saveNativeOwnership({version:1,home,configHome:home,peerId:peer.id,phase:'bound',id:submission?.id??randomUUID(),submission:submission?.submission,sessionId:model,
      handle:model,native:{pid,startedAt:'test'},createdAt:Date.now()});
    session(pid,model,true);
    return store.adopt(peer.id,input);
  };
  const old=register(store.placeholder('claude',home),'previous',process.pid),caller=store.register(registration('codex','caller'));
  store.setSetting('ownedClaudePolicy:'+old.id,{sessionId:old.sessionId,inboundAccept:false});
  const room=store.rooms.create([caller.id,old.id]),roster=new RoomCoordinator(store,{} as RoomCoordinatorPorts);
  const notices:string[]=[],retired:string[]=[],launched:string[]=[];
  const options={unknown:false,idle:true,mismatch:false,missing:false,decisionOnly:false};
  const retiring=new Set<string>();
  const bind=(peer:Peer)=>{
    const next=register(peer,options.mismatch?'unexpected':'new',process.pid+1);
    const key='ownedClaudePolicy:'+peer.id;
    store.setSetting(key,{...store.setting<object>(key),sessionId:next.sessionId});
    return next;
  };
  const ports:ConstructorParameters<typeof ClaudeReplacements>[3]={
    enabled:()=>true,blocked:()=>false,occupied:()=>false,profile:new PartnerProfiles(store,home,DEFAULT_CONFIG),pump:()=>{},
    swap:(...args)=>roster.replaceClaude(...args),notify:(_id,_key,message)=>notices.push(message),
    lifecycle:{
      prepare:async(peer,{stagedClaude}={})=>{
        const reservation=randomUUID(),id=randomUUID();
        const inboundAccept=stagedClaude!.permission==='prompting';
        store.setSetting('ownedClaudePolicy:'+peer.id,{sessionId:null,inboundAccept,reservation,creationRuntimeId:id});
        stagedClaude!.authorize();stagedClaude!.beforeCreate(id);launched.push(peer.id);
        saveNativeOwnership({version:1,home,configHome:home,peerId:peer.id,phase:'intent',id,createdAt:Date.now(),
          submission:{stage:'submitted',attempt:1,cwd:peer.cwd,reservation,submittedAt:Date.now()}});
        if(options.unknown)throw Error('创建回执超时');
        bind(peer);
        const ep=store.endpoint(peer.id)!;
        if(options.decisionOnly)store.saveEndpoint({...ep,nativePermission:{...ep.nativePermission!,mode:'unknown'},
          nativeDecision:{bash:'allow',observedAt:Date.now()},nativeInbound:{policy:'accept',source:'flag',observedAt:Date.now()}});
      },
      reconcileUnregisteredCreation:async()=>{throw Error('仍未确认');},
      verifyOwnedClaudeLaunch:async()=>{},ownedClaudeLaunchReady:()=>true,claudeReplacementIdle:peer=>peer.state==='ready',
      queueRetirements:ids=>{retired.push(...ids);for(const id of ids)retiring.add(id);return ids;},
      retirements:()=>Object.fromEntries([...retiring].map(id=>[id,{attempts:0,nextAt:0}])),
    },
    adapter:{list:async()=>[{kind:'background',sessionId:'previous',id:'previous',pid:process.pid,status:options.idle?'idle':'busy'},
      ...options.missing?[]:[{kind:'background',sessionId:'new',id:'new',pid:process.pid+1,status:'idle'}]],
      discover:async()=>undefined},
  };
  const restart=()=>new ClaudeReplacements(store,home,DEFAULT_CONFIG,ports),service=restart();
  let decide:(approved:boolean)=>void;
  const request=()=>service.request(caller,old,{model:'new'},(form,settle)=>{
    assert.match(form.message,/新的会话不会带上原来的对话内容/);decide=settle;return{request_id:'request'};
  });
  const finish=(id:string)=>{
    retiring.delete(id);
    store.deactivate(id);store.updatePeer(id,{state:'offline'});
    store.setSetting('claudeReplacementReceipt:'+id,store.setting('claudeReplacementRetire:'+id));
  };

  const tick=()=>restart().tick();
  return{service,store,old,room,caller,options,notices,launched,retired,retiring,request,settle:(answer:boolean)=>decide(answer),tick,finish,session,
    home,ports,bind,restart,register,decision:()=>decide};
}
