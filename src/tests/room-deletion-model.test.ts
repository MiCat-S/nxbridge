import test from 'node:test';
import assert from 'node:assert/strict';
import {modelTraces} from './support/model-traces.js';
import {roomDeletionFixture} from './support/room-deletion-fixture.js';
import {deletionCustody,deletionRoute} from '../broker/rooms/deleted-session-state.js';
import {projectStatus} from '../broker/health/status-projection.js';

interface Frame {
  task:string;phase:string;held:boolean;launches:number;notices:string[];retained:number;retiredPeer:number;
  row:string;retirement:string;peer:number;member:number;session:number;route:number;revision:number;work:string;
  now:number;wakes:number;stops:number;other:string;keys:Record<string,number>;
}

const traces=['deletion','restored','consent','scope','transferred','invalid','pairHistory','recoveredHistory'];
for(const [name,frames] of modelTraces<Frame>('memberReplacement').filter(([id])=>traces.includes(id))){
  test('Quint 房间删除恢复逐事件回放 '+name,async t=>{
    t.mock.timers.enable({apis:['Date'],now:3_600_000});
    const f=roomDeletionFixture(t,'codex',frames.some(frame=>frame.event==='pair'));
    const {store,room,old,sender}=f,ledger=store.rooms;
    const original=ledger.membership(room.id,old.id)!;
    const routes=new Set([deletionRoute(f.endpoint())]);
    let revision=room.revision,question:string|undefined,wakes=0,blocked=false;
    const current=()=>ledger.room(room.id)!;
    f.ports.blocked=()=>blocked;
    for(const {event,state} of frames){
      switch(event){
        case'init':break;
        case'pair':assert.equal(current().kind,'pair');f.deleted();break;
        case'promote':revision=ledger.adoptPair(room.id,revision).revision;f.service.rosterChanged(room.id);break;
        case'pairProof':
          assert.equal(store.setting<{pairId:string}>('sessionDeleted:'+old.id)?.pairId,room.id);
          await f.tick();break;
        case'unverified':f.holder('unknown');break;
        case'dead':f.holder('dead');break;
        case'investigating':f.investigate();break;
        case'missing':await f.missing();break;
        case'deleted':f.deleted();break;
        case'present':f.observe();break;
        case'recoveredHistory':f.restoreFile();break;
        case'inspectLoss':await f.inspectLoss();break;
        case'route':
          store.saveEndpoint({...f.endpoint(),address:'unix://second'});blocked=true;f.holder('unknown');break;
        case'tick':await f.tick();break;
        case'reboot':case'restart':f.restart();break;
        case'early':t.mock.timers.tick(299_000);break;
        case'second':t.mock.timers.tick(1000);break;
        case'hour':t.mock.timers.tick(3600_000);break;
        case'registration':f.registration();break;
        case'verified':f.verdict('verified');break;
        case'invalid':f.verdict('invalid');break;
        case'targetTransferred':f.transferred();break;
        case'takeover':store.updatePeer(old.id,{owner:'user'});break;
        case'leave':f.leave();break;
        case'released':f.released();break;
        case'offline':f.offline();break;
        case'wake':
          if(!f.service.held(old.id)&&f.peer().owner==='nxbridge')wakes++;
          break;
        case'reply':{
          question=ledger.accept({roomId:room.id,expectedRevision:current().revision,senderId:sender.id,callId:'request',
            body:'需要回复',addressees:[{peerId:old.id,replyRequired:true}]}).message.id;
          ledger.transition({messageId:question,membershipId:original.id},'contextObserved');break;
        }
        case'settled':{
          blocked=false;
          if(question){
            const {message}=ledger.accept({roomId:room.id,expectedRevision:current().revision,senderId:old.id,callId:'answer',
              inReplyTo:question,body:'已经完成',addressees:[{peerId:sender.id,replyRequired:false}]});
            ledger.transition({messageId:message.id,membershipId:ledger.membership(room.id,sender.id)!.id},'contextObserved');
          }
          break;
        }
        default:assert.fail('未回放事件 '+event);
      }
      const op=f.op(),target=f.target(),replacement=target&&ledger.membership(room.id,target);
      const actual=replacement?store.peer(target):f.peer(),endpoint=store.endpoint(actual.id)!;
      routes.add(deletionRoute(endpoint));
      const members=[{...actual,member_id:actual.id,address:actual.id,enabled:true}];
      const {problems}=projectStatus({members,room:current(),replacements:f.service.status(room.id)});
      const rows=problems.filter(problem=>problem.code==='room_session_deleted');
      assert.ok(rows.length<=1,event);
      if(rows.length)assert.equal(rows[0]!.owner,state.row==='leave'?'user':'auto',event);
      const kept=store.settingKeys('roomDeletionCustody'),saved=target&&deletionCustody(store,target);
      const key=(prefix:string)=>store.settingKeys('claudeReplacement'+prefix).length;
      const seen:Frame={
        now:Date.now()/1000,task:op?'deleted':'',phase:op?.phase??'',held:f.service.held(old.id),
        launches:f.launches.length,notices:f.notices,retained:kept.length,retiredPeer:saved?2:0,
        row:rows.length?rows[0]!.zh.includes('nxbridge room leave')?'leave':'checkHistory':'',
        retirement:f.service.retirements().length?'retireStage':'',work:ledger.hasReplacementWork(original.id)?'reply':'',
        peer:actual.id===old.id?1:2,member:replacement&&replacement.id!==original.id?2:1,
        session:actual.sessionId===old.sessionId?1:2,route:routes.size,
        revision:ledger.membership(room.id,old.id)||replacement?current().revision-revision+1:1,
        stops:f.retiring.has(old.id)&&!replacement?1:0,wakes,other:'',
        keys:{op:key(''),stage:key('Stage'),receipt:key('Receipt'),retire:key('Retire')},
      };
      assert.deepEqual(seen,state,name+' / '+event);
      if(replacement){
        assert.equal(actual.name,old.name);
        assert.equal(actual.cwd,old.cwd);
        assert.equal(actual.model,old.model);
        assert.equal(actual.effort,old.effort);
        assert.equal(ledger.pendingGroup(target).length,0);
        assert.equal(ledger.membership(room.id,old.id),undefined);
      }
    }
  });
}
