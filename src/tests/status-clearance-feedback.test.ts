import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {harness} from './support/mod-harness.js';
import {publishRecycleFeedback,recycleFeedbackView,recycleRecipients} from '../broker/recovery/codex-recycle-feedback.js';
import {consumeRecycleFeedback,recycleFeedback} from '../storage/recycle-feedback.js';

type State={feedback:boolean;shown:number;claimed:boolean};
for(const [name,frames] of modelTraces<State>('statusClearance')){
  if(!frames.some(f=>f.event==='offer'))continue;
  test('恢复反馈仅由原窗口领取一次 '+name,async t=>{
    t.mock.timers.enable({apis:['Date'],now:1700000000000});
    const {c,x,broker,store}=fixture(t);broker.enableRooms();
    store.updatePeer(x.id,{owner:'nxbridge'});
    store.saveEndpoint({...store.endpoint(c.id)!,nativeSession:{interactive:true}});
    const sender=store.register(registration('agy','another'));
    const pair=frames[0]!.event==='claude-pair'?store.pair(c.id,x.id):undefined;
    const room=pair??store.rooms.create([c.id,x.id]);
    let legacy=false,line='',claimed=false,oldWindow=false;
    let offer:string|undefined,response:ReturnType<typeof consumeRecycleFeedback>;
    const prior:string[]=[];
    let mod=await harness();await mod.run('session.start',{});
    const available=()=>recycleFeedbackView(store,store.peer(c.id)).ids;
    for(const [i,{event,state}] of frames.entries()){
      const why=name+' '+i+' '+event;
      const current=store.rooms.room(room.id)!;
      switch(event){
        case'endpoint':{
          const endpoint=store.endpoint(c.id)!;
          store.deactivate(c.id,endpoint.epoch);store.saveEndpoint({...endpoint,epoch:why});break;
        }
        case'promote':store.rooms.promotePair(room.id,sender.id,current.revision);break;
        case'disableSender':case'enableSender':store.updatePeer(current.kind==='pair'?x.id:sender.id,{enabled:event==='enableSender'});break;
        case'disableSubject':case'enableSubject':store.updatePeer(x.id,{enabled:event==='enableSubject'});break;
        case'legacyMod':case'reload':
          prior.push(...mod.toasts);legacy=event==='legacyMod';mod=await harness();await mod.run('session.start',{});
          offer=undefined;response=undefined;break;
        case'restart':case'handoff':offer=undefined;break;
        case'before':t.mock.timers.tick(299999);break;
        case'five':t.mock.timers.tick(300000);break;
        case'context':mod.session('different');oldWindow=true;break;
        case'actionable':case'uncertainty':{
          const uncertain=[];
          if(event==='uncertainty'){
            const {message}=store.rooms.accept({roomId:room.id,expectedRevision:current.revision,senderId:c.id,
              callId:why,body:'等待原生回执',addressees:[{peerId:x.id,replyRequired:false}]});
            const copy=store.rooms.deliveryFor(message.id,x.id)!;
            assert.ok(current.kind==='pair'?store.claimPair(message.id):store.rooms.claim(copy,'generation'));
            store.rooms.transition(copy,'unknown');
            uncertain.push({id:message.id,attempts:1});
          }
          line='反馈 '+i;claimed=false;offer=undefined;response=undefined;oldWindow=false;
          const recipients=recycleRecipients(store,room.id,x.id,[c]);
          publishRecycleFeedback(store,c,{id:why,pairId:room.id,peerId:x.id},{held:[],uncertain:[],recipients},
            event==='actionable'?'user':'auto',line,uncertain);break;
        }
        case'offer':case'repeat':offer=available().at(-1);break;
        case'claim':
          if(offer&&!oldWindow)response=consumeRecycleFeedback(store,c.id,offer);
          claimed||=!!response;break;
        case'lostReply':response=undefined;break;
        case'display':
          if(response){

            if(legacy)mod.$.ui.toast(response.user_text.replace(/。$/,''));
            else{
              mod.response('status',{paired:false,self:{id:c.id},status_bar:{},native_feedback:[offer]});
              mod.response('native-user-status',(input:{feedback_check?:string})=>input.feedback_check?
                {feedback_current:!oldWindow&&recycleFeedback(store,c.id).some(r=>r.toast?.id===input.feedback_check&&!r.toast?.line)}:response);
              await mod.tick('status');
            }
            response=undefined;
          }
          break;
      }
      assert.equal(!oldWindow&&available().length>0,state.feedback,why);
      assert.equal(claimed,state.claimed,why);
      assert.equal([...prior,...mod.toasts].filter(text=>text===line).length,state.shown,why);
    }
  });
}
