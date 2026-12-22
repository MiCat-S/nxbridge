import assert from 'node:assert/strict';
import {existsSync,mkdirSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import type {TestContext} from 'node:test';
import {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import type {Room} from '../../shared/room-model.js';
import {DEFAULT_CONFIG} from '../../config/defaults.js';
import {RoomCoordinator,type RoomCoordinatorPorts} from '../../broker/rooms/coordinator.js';
import type {RoomDeletionPorts} from '../../broker/rooms/deleted-sessions.js';
import {DeletedSessions} from '../../broker/deleted-sessions.js';
import {deletionEndpoint,deletionKey,deletionStage,recordDeletionRelease,type RoomDeletion} from '../../broker/rooms/deleted-session-state.js';
import {recordSessionHistory,verifySessionHistory} from '../../broker/recovery/session-history.js';
import {PartnerProfiles} from '../../broker/profiles/partner-profile.js';
import {registration as input} from './registration.js';
import {temporary} from './temporary.js';

export function roomDeletionFixture(t:TestContext,host:'claude'|'codex'='codex',pair=false,
  initial?:{store:Store;home:string;room:Room;old:Peer;sender:Peer}){
  const store=initial?.store??new Store(':memory:'),home=initial?.home??temporary(t);
  if(!initial)t.after(()=>store.close());
  const old=initial?.old??store.adopt(store.placeholder(host,home).id,input(host,'original',{
    state:'ready',cwd:home,name:'审阅成员',model:'model-1',effort:'high',
  }));
  const sender=initial?.sender??store.register(input(host==='claude'?'codex':'claude','sender'));
  const room=initial?.room??(pair?store.rooms.room(store.pair(old.host==='claude'?old.id:sender.id,old.host==='codex'?old.id:sender.id).id)!:
    store.rooms.create([sender.id,old.id]));
  const roster=new RoomCoordinator(store,{} as RoomCoordinatorPorts);
  const directory=path.join(home,host==='codex'?'sessions':'projects','room');
  mkdirSync(directory,{recursive:true});
  const file=path.join(directory,(host==='codex'?'rollout-2026-':'')+old.sessionId+'.jsonl');
  const peer=()=>store.peer(old.id),endpoint=()=>deletionEndpoint(store,old.id)!;
  if(!initial)store.saveEndpoint({...endpoint(),configHome:home,nativeSession:{transcriptPath:file}});
  const restoreFile=(sid=peer().sessionId)=>{
    writeFileSync(file,JSON.stringify(host==='codex'?{type:'session_meta',payload:{id:sid}}:{type:'user',sessionId:sid})+'\n','utf8');
  };
  const record=()=>{
    restoreFile();
    store.saveEndpoint({...endpoint(),configHome:home,nativeSession:{transcriptPath:file}});
    recordSessionHistory(store,peer(),endpoint());
  };
  const observe=()=>{record();service.observe(peer(),endpoint());};
  const remove=()=>{if(!existsSync(file))record();unlinkSync(file);};
  let state:'alive'|'dead'|'unknown'='unknown',result:Awaited<ReturnType<RoomDeletionPorts['verify']>>='waiting';
  let investigation=false,occupied=false;
  const launches:string[]=[],notices:string[]=[],retiring=new Set<string>();
  const ports:RoomDeletionPorts={
    enabled:id=>store.getPeer(id)?.enabled!==false,profile:new PartnerProfiles(store,home,DEFAULT_CONFIG),
    blocked:()=>false,occupied:()=>occupied,investigation:p=>p.id===old.id&&investigation,
    prepare:async(target,options)=>{
      await options.beforeSubmit();
      options.beforeCreate({runtimeId:target.id});
      launches.push(target.id);
    },
    reconcile:async()=>{throw Error('原生启动仍待确认');},
    verify:async()=>result,valid:()=>result==='verified',
    retire:id=>{retiring.add(id);},retiring:id=>retiring.has(id),
    swap:(...args)=>roster.replaceMember(...args),
    notify:(id,key,message,subject)=>{
      assert.match(message,/"context_reset":true/);
      assert.ok(key.startsWith('member-reset:'+store.rooms.membership(room.id,subject)?.id+':'));
      if(id===sender.id)notices.push('reset');
    }
  };
  const restart=()=>{
    state='unknown';result='waiting';
    const unexpected=()=>assert.fail('房间删除不能触发旧配对恢复');
    return new DeletedSessions(store,DEFAULT_CONFIG,{room:ports,holder:async()=>state,busy:()=>false,
      change:unexpected,cancel:unexpected,beforeCreate:unexpected,prepare:unexpected,retire:unexpected});
  };
  let manager=restart(),service=manager.rooms!;
  const op=()=>store.setting<RoomDeletion>(deletionKey(old.id));
  const target=()=>launches.at(-1)!;
  const registration=(id=target())=>{
    const current=store.peer(id);
    const next=store.adopt(id,input(host,'fresh-'+id,{state:'ready',cwd:current.cwd,name:'宿主名',model:peer().model,effort:peer().effort}));
    service.observe(next,store.endpoint(id)!);
    return next;
  };
  const verify=()=>verifySessionHistory(store,peer(),endpoint(),{fresh:true});
  return {store,home,old,sender,room,ports,op,launches,notices,retiring,peer,endpoint,target,restoreFile,observe,registration,
    get service(){return service;},
    restart:()=>{manager=restart();service=manager.rooms!;},
    tick:()=>service.sweep((p,e)=>verifySessionHistory(store,p,e,{fresh:true})),
    holder:(next:typeof state)=>{state=next;},
    verdict:(next:typeof result)=>{result=next;},
    occupied:(value:boolean)=>{occupied=value;},
    deleted:()=>manager.deleted(peer(),endpoint()),
    investigate:()=>{investigation=true;service.investigate(peer(),endpoint());},
    missing:async()=>{
      remove();
      assert.equal(await verify(),'missing');
      service.investigate(peer(),endpoint());
    },
    inspectLoss:async()=>{
      if(!store.setting('sessionHistory:'+old.id))remove();
      assert.equal(await verify(),'missing');state='dead';occupied=false;
      service.investigate(peer(),endpoint());
    },
    released:()=>{
      const id=target();
      assert.equal(deletionStage(store,id),undefined);
      const stage=store.setting<{id:string}>('roomDeletionCustody:'+id)!;
      recordDeletionRelease(store,id,stage.id);retiring.delete(id);
    },
    offline:()=>{store.deactivate(target());store.updatePeer(target(),{state:'offline'});},
    transferred:()=>{
      store.updatePeer(target(),{owner:'user'});
      service.observe(store.peer(target()),store.endpoint(target())!);
    },
    leave:()=>{store.rooms.leave(room.id,old.id);service.rosterChanged(room.id);},
  };
}
