import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {currentUserMembership,observedUserOrigin} from '../broker/rooms/native-user.js';
import {Questions} from '../integration/mcp/questions.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {BridgeError} from '../shared/errors.js';
import {projectStatus} from '../broker/health/status-projection.js';
import type {Actor} from '../types.js';

interface Expected {
  expired:boolean;retained:boolean;withdrawable:boolean;replaceable:boolean;lastRequest:number;notices:number;
  results:{id:number;late:boolean;phase:string;replacementId:number}[];
}
const jumps:Record<string,number>={ms:1,before:299999,five:300000,ten:600000,almostTen:599999,day:86400000};
const questions=[{header:'选择',id:'choice',question:'使用哪一种？',isOther:true}];
for(const [name,frames] of modelTraces<Expected>('statusClearance')){
  if(!frames.some(f=>['original','replacement'].includes(f.event)))continue;
  test('过期题权限和迟答逐题回放 '+name,t=>{
    t.mock.timers.enable({apis:['Date'],now:1700000000000});
    const {store,c,x,broker}=fixture(t);
    broker.enableRooms();store.updatePeer(x.id,{owner:'nxbridge'});
    store.saveEndpoint({...store.endpoint(c.id)!,nativeSession:{interactive:true}});
    const pair=frames[0]!.event==='claude-pair'?store.pair(c.id,x.id):undefined;
    const room=pair??store.rooms.create([c.id,x.id]);
    const actor=(id:string,callId:string):Actor=>{
      const peer=store.peer(id),binding=store.bindings.current(id);
      return{host:peer.host,sessionId:peer.sessionId!,callId,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
    };
    const create=()=>{
      const book=new Questions(store,{...DEFAULT_CONFIG,questionTimeoutMs:600000});
      book.configureUserRouting({
        capture:()=>undefined,resolve:q=>q.userOrigin,presentation:()=>({surface:'claude',toolOnly:true}),
        current:(_,origin,settling)=>!!currentUserMembership(store,origin,room.id,settling),
        present:async()=>undefined,notify(){},returned(){},
      });
      return book;
    };
    let book=create(),held=false;
    const ids:string[]=[],deadlines:number[]=[];
    function claim(id:string,old=false){
      const q=store.question(id);
      ids.push(id);
      if(old){q.expiresAt=Date.now()-86400000;q.status='timed_out';q.returnEligible=true;}
      else{

        if(q.userRouting){q.userRouting.toolOnly=true;store.saveQuestion(q);}
        book.freshUserBoundary(q.userOrigin!,Date.now()+1);
        const routed=store.question(id);
        assert.equal(routed.status,'awaiting_user');
        routed.claimedForm={requestId:routed.userRouting!.lease,id:'claim:'+id,expiresAt:routed.expiresAt};
        deadlines.push(routed.expiresAt);store.saveQuestion(routed);return;
      }
      deadlines.push(q.expiresAt);store.saveQuestion(q);
    }
    const change=(id:string,continuation=false)=>{
      const before=store.peer(id),binding=store.bindings.current(id),endpoint=store.endpoint(id)!;
      const sessionId='next-'+before.sessionId,epoch='next-'+binding?.epoch;
      store.deactivate(id,endpoint.epoch);
      store.updatePeer(id,{sessionId});
      if(binding)store.bindings.save({...binding,sessionId,epoch});
      store.saveEndpoint({...endpoint,epoch:'next-'+endpoint.epoch,...(binding?{bindingEpoch:epoch}:{})});
      if(continuation)book.rotate({id,peerId:id,pairId:room.id,reason:'switch',continuation:true,
        oldSessionId:before.sessionId!,sessionId,oldEpoch:binding!.epoch,epoch,at:Date.now(),unanswered:[],uncertain:[]});
    };
    for(const [i,{event,state}] of frames.entries()){
      const why=name+' '+i+' '+event;
      const id=ids.at(event==='firstAnswer'?0:event==='priorAnswer'||event==='priorWithdraw'?-2:-1);
      if(jumps[event])t.mock.timers.tick(jumps[event]!);
      switch(event){
        case'handoff':case'restart':book=create();book.recover(true);break;
        case'original':case'replacement':case'oldExpired':{
          const origin=observedUserOrigin(store,c.id,room.id);assert.ok(origin,why);
          const route=pair??{room:store.rooms.room(room.id)!,respondentId:c.id};
          const made=book.requestUser(route,store.peer(x.id),actor(x.id,why),{questions,
            ...(event==='original'?{}:{replaces:{id:'previous:'+i,askedAt:Date.now()-600000}})},
          {mode:'forward',origin,waitForHuman:true});
          claim(String(made.request_id),event==='oldExpired');break;
        }
        case'lateAnswer':case'priorAnswer':case'firstAnswer':
          book.recoverFormAnswer(store.peer(c.id),actor(c.id,why),store.question(id!).claimedForm?.requestId??id!,'claim:'+id,'accept',{choice:'甲'});break;
        case'pauseRoom':store.rooms.setPaused(room.id,true);book.sweep();break;
        case'resumeRoom':book.sweep();store.rooms.setPaused(room.id,false);break;
        case'disableSender':case'enableSender':store.updatePeer(x.id,{enabled:event==='enableSender'});break;
        case'disableWindow':case'enableWindow':store.updatePeer(c.id,{enabled:event==='enableWindow'});break;
        case'offline':case'pause':case'resume':store.updatePeer(c.id,{state:event==='offline'?'offline':event==='pause'?'paused':'ready'});break;
        case'timeout':case'lateScan':book.sweep();break;
        case'destinationHeld':case'destinationReady':held=event==='destinationHeld';break;
        case'otherSender':change(x.id);break;
        case'switch':case'otherWindow':case'continuation':change(c.id,event==='continuation');break;
        case'endpoint':{
          const endpoint=store.endpoint(c.id)!;
          store.deactivate(c.id,endpoint.epoch);
          store.saveEndpoint({...endpoint,epoch:'endpoint:'+i});break;
        }
        case'returned':book.userReturned(observedUserOrigin(store,c.id,room.id)!,Date.now());break;
        case'askAgain':case'withdraw':case'priorWithdraw':
          try{
            const next=book.replaceUser(store.peer(x.id),actor(x.id,why),{questions,replaces_request_id:id!,withdraw:event!=='askAgain'},
              origin=>held?{mode:'held',origin,reason:'user_window_unavailable'}:{mode:'forward',origin});
            if(next.request_id&&!ids.includes(String(next.request_id)))claim(String(next.request_id));
          }catch(error){
            assert.ok(error instanceof BridgeError&&['question_not_expired','question_already_replaced','user_return_unverified',
              'user_window_unavailable','not_question_origin','not_question_party'].includes(error.code),why+' '+String(error));
          }
          break;
      }
      const result=book.expiredObservation(room.id,c.id),view=projectStatus({members:[],expired:result.expired});
      assert.equal(!!view.status_bar.info,state.expired,why);
      assert.equal(view.status_bar.user,undefined,why);
      assert.equal(result.fields.expired_question_notices?.length??0,state.notices,why);
      const current=ids.length?store.question(ids.at(-1)!):undefined;
      assert.equal(ids.length,state.lastRequest,why);
      assert.equal(store.timedOutUserQuestions(room.id).some(q=>q.id===current?.id),state.retained,why);
      assert.equal(!!current&&book.replacementAccess(store.peer(x.id),current)==='withdrawable',state.withdrawable,why);
      const returned=book.expiredObservation(room.id,x.id).fields.expired_user_questions;
      assert.equal(!held&&!!current?.returnedAt&&!current.replaces&&!!returned?.some(q=>q.request_id===current.id),state.replaceable,why);
      assert.deepEqual(ids.map((id,index)=>{
        const q=store.question(id);
        assert.equal(q.expiresAt,deadlines[index],why);
        const phase=q.withdrawnAt?'withdrawn':q.status==='timed_out'?'expired':['answered','cancelled'].includes(q.status)?q.status:'active';
        return{id:index+1,phase,late:!!q.lateUserAnswer,replacementId:q.replacementId?ids.indexOf(q.replacementId)+1:0};
      }),state.results,why);
    }
  });
}
