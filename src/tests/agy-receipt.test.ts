import assert from 'node:assert/strict';
import test from 'node:test';
import {recreation,restoreAgyReceipt} from '../broker/rooms/agy-receipt.js';
import type {AgyRoomStatus} from '../broker/rooms/agy-runtime.js';
import {detachedFormationLaunch,finishFormationActivation,formationActivation,reserveFormationActivation} from '../broker/rooms/formation-activation.js';
import type {RoomFormationHosts} from '../broker/rooms/formation-hosts.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
import {processIdentity} from '../process/process.js';
import {fixture,restartFixture,until} from './support/agy-field.js';
import {modelTraces} from './support/model-traces.js';

interface Slot {gate:string;vault:string;memory:boolean;disk:string;process:string;permit:string;starts:number}
const sid='saved-field-session';

test('Gemini 私有暂存无法写入不影响正常归属登记和唯一一次投递',async t=>{
  const f=fixture(t),write=f.store.setSetting.bind(f.store);
  let attempted=false;
  t.mock.method(f.store,'setSetting',(key:string,value:unknown)=>{
    if(key.startsWith('agyOpeningReceipt:')){attempted=true;throw Error('隔离暂存拒写');}
    write(key,value);
  });
  const original=await f.start();
  assert.ok(attempted);
  assert.equal(f.store.peer(f.target.id).sessionId,sid);
  assert.equal(f.status().receivedSid,undefined);
  assert.equal(f.store.rooms.deliveryFor(original.id,f.target.id)?.attempts,1);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
});

test('Gemini 暂存只补写原进程和原编号，恢复启动中断也不能丢掉原持有者',async t=>{
  const f=fixture(t,'ok',true),{room,target,store}=f,first=f.send();
  const scope={roomId:room.id,memberId:target.id,membershipId:store.rooms.membership(room.id,target.id)!.id};
  const files=new AgyRuntimeRecords(f.home),records=(f.adapter as unknown as {records:AgyRuntimeRecords}).records;
  t.mock.method(records,'set',(record:Parameters<AgyRuntimeRecords['set']>[0])=>{
    if(record.sessionId)throw Error('隔离主文件拒写');
    files.set(record);
  });
  await f.broker.pump();await until(()=>f.status()?.receivedSid===true&&f.runtime.handoffReady());
  const original=files.get(scope)!,{adapter,runtime}=await restartFixture(t,f);
  const tick=async()=>{f.due();runtime.poll();await until(()=>runtime.handoffReady());};
  for(const patch of [{sessionId:'unrelated'},{process:{...original.process!,pid:process.pid}}]){
    const foreign={...original,...patch};files.set(foreign);
    await tick();
    assert.deepEqual(files.get(scope),foreign);
    assert.equal(runtime.status(room.id)?.retryIncidentId,undefined);
    assert.equal(store.settingKeys('agyOpeningReceipt').length,1);
    assert.equal(store.peer(target.id).sessionId,null);
  }
  files.set(original);
  const launcher=adapter as unknown as {launch:typeof import('../hosts/agy/stdio.js').openAgyStdio};
  let during:ReturnType<typeof files.get>;
  t.mock.method(launcher,'launch',async()=>{during=files.get(scope);throw Error('隔离启动中断');});
  await tick();
  assert.equal(during?.sessionId,sid);assert.equal(during?.generation,original.generation);
  assert.deepEqual(during?.process,original.process);
  assert.equal(store.settingKeys('agyOpeningReceipt').length,0);
  const restarted=await restartFixture(t,f);
  f.due();restarted.runtime.poll();await until(()=>restarted.runtime.handoffReady());
  assert.equal(store.rooms.deliveryFor(first.id,target.id)?.state,'contextObserved');
  assert.deepEqual(f.messages().filter(row=>row.method==='session/resume').map(row=>row.params.sessionId),[sid]);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
});

test('Gemini 旧标志不依赖新消息推进，探活中绑定、恢复中和申请人换会话都阻止重建',async t=>{
  const f=fixture(t,'controlled'),{store,target,room,runtime,adapter}=f;
  const member=store.rooms.membership(room.id,target.id)!;
  t.mock.method((runtime as unknown as {ports:{wake():void}}).ports,'wake',()=>{});
  reserveFormationActivation(store,{planId:'无新消息',roomId:room.id,member,peer:target,kind:'new',origin:f.selector().actor});
  runtime.poll();await until(()=>f.messages().some(row=>row.method==='session/new'));
  f.wires[0]!.disconnect();await until(()=>runtime.handoffReady());
  const entry=formationActivation(store,target.id)!;
  finishFormationActivation(store,target.id,entry);

  store.setSetting('agyRoomStatus:'+target.id,{memberId:target.id,membershipId:member.id,state:'starting',
    openingGeneration:entry.creationRuntimeId,receivedSid:true});
  const tick=async()=>{f.due();runtime.poll();await until(()=>runtime.handoffReady());};
  const probe=adapter.previousProcessState.bind(adapter);
  const change=t.mock.method(adapter,'previousProcessState',async(scope:Parameters<typeof probe>[0])=>{
    const state=await probe(scope);
    store.bindings.save({key:'隔离窗口',host:'agy',configHome:f.home,pid:process.pid,procStart:'隔离代次',
      peerId:target.id,sessionId:'other',epoch:'epoch',active:true,transitioning:false,observedAt:Date.now()});
    return state;
  });
  await tick();assert.equal(f.status().retryIncidentId,undefined);
  change.mock.restore();store.bindings.save({...store.bindings.current(target.id)!,active:false});
  store.setSetting('managedRecovery:'+target.id,{state:'pending'});
  await tick();assert.equal(f.status().retryIncidentId,undefined);
  store.deleteSetting('managedRecovery:'+target.id);
  await tick();const stale=f.status().retryIncidentId;assert.ok(stale);
  store.updatePeer(target.id,{sessionId:'other'});assert.equal(f.status().retryIncidentId,undefined);
  store.updatePeer(target.id,{sessionId:null});
  await tick();const incident_id=f.status().retryIncidentId;assert.ok(incident_id);assert.notEqual(incident_id,stale);
  await assert.rejects(f.broker.dispatch('partner.recover',{...f.selector(),action:'retry',incident_id:stale,reason:'旧编号'}),{code:'incident_changed'});
  await f.broker.dispatch('partner.recover',{...f.selector(),action:'retry',incident_id,reason:'无待处理消息'});
  store.updatePeer(f.sender.id,{sessionId:'changed'});
  await tick();
  assert.equal(f.status().receivedSid,true);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
});

for(const [name,trace] of modelTraces<Slot>('agyReceipt'))test('Gemini 编号回执轨迹 '+name,async t=>{
  const f=fixture(t,'controlled',true),{store,room,target}=f;
  let {runtime,adapter,broker}=f;
  const member=store.rooms.membership(room.id,target.id)!,scope={roomId:room.id,memberId:target.id,membershipId:member.id};
  const files=new AgyRuntimeRecords(f.home),record=()=>files.get(scope)!,key='agyRoomStatus:'+target.id;
  const active=()=>runtime.status(room.id),stored=()=>store.setting<AgyRoomStatus>(key)!;
  const wire=()=>f.wires.at(-1)!,calls=(method:string)=>f.messages().filter(row=>row.method===method);
  const idle=()=>until(()=>runtime.handoffReady());
  const tick=async()=>{f.due();runtime.poll();await idle();};
  const backup=()=>store.settingKeys('agyOpeningReceipt')[0];
  const write=store.setSetting.bind(store),legacy=trace.some(row=>row.event==='legacy');
  let writable=false,incident:string|undefined,original:ReturnType<typeof record>|undefined,unknown:string|undefined;
  const isolate=()=>{
    t.mock.method((runtime as unknown as {ports:{wake():void}}).ports,'wake',()=>{});
    const records=(adapter as unknown as {records:AgyRuntimeRecords}).records,save=records.set.bind(records);
    t.mock.method(records,'set',(record:Parameters<typeof save>[0])=>{
      if(!writable&&record.sessionId)throw Error('隔离文件写入失败');
      save(record);
    });
  };
  if(legacy)t.mock.method(store,'setSetting',(key:string,value:unknown)=>{
    if(key.startsWith('agyOpeningReceipt:'))throw Error('隔离旧版只有回执标志');
    write(key,value);
  });
  const request=(incident_id:string)=>broker.dispatch('partner.recover',{...f.selector(),action:'retry',incident_id,reason:'原编号已丢失，核对后申请重建'});
  reserveFormationActivation(store,{planId:'隔离回执恢复',roomId:room.id,member,peer:target,kind:'new',origin:f.selector().actor});
  isolate();runtime.poll();await until(()=>calls('session/new').length===1);
  for(const [index,{event,state}] of trace.entries()){
    const previous=trace[index-1]?.state,why=name+' #'+index+' '+event;
    switch(event){
      case'init':break;
      case'detach':store.rooms.leave(room.id,target.id);break;
      case'backup':case'legacy':
        await wire().notify('_answer',{});await idle();original=record();
        assert.equal(stored().receivedSid,true,why);
        assert.doesNotMatch(JSON.stringify([active(),stored(),store.events()]),/saved-field-session/);
        if(state.gate==='ok')assert.equal(active()?.status_text?.zh.includes('不要重启'),legacy,why);
        break;
      case'restart':
        ({runtime,adapter,broker}=await restartFixture(t,f));isolate();break;
      case'live':{
        const {pid,startedAt,generationFormat}=await processIdentity(process.pid);
        files.set({...record(),process:{pid,startedAt,generationFormat}});
        await tick();assert.equal(active()?.retryIncidentId,undefined,why);break;
      }
      case'dead':
        if(previous?.process==='live')files.set(original!);
        if(state.vault==='marker'&&state.permit==='none'){
          await tick();incident=active()?.retryIncidentId;
          assert.equal(!!incident,!state.memory,why);
        }else assert.equal(await adapter.previousProcessState(scope),'dead',why);
        break;
      case'auto':case'on':
        if(event==='on')runtime.resumeDelivery(target.id);
        await tick();
        if(state.disk==='lost')assert.equal(active()?.retryIncidentId,undefined,why);
        else incident=active()?.retryIncidentId;
        break;
      case'obsolete':await assert.rejects(request('stale'),{code:'incident_changed'});break;
      case'request':
        if(previous?.permit==='none'&&state.permit==='pending'){
          assert.ok(incident,why);assert.match(active()!.status_text!.en,/recover_partner/);
          await request(incident);assert.equal(active()!.rearmPending,true,why);
        }else await assert.rejects(request(incident??record().generation),{code:'incident_changed'});
        break;
      case'flush':{
        writable=true;

        const remove=store.deleteSetting.bind(store),stop=t.mock.method(store,'deleteSetting',(k:string)=>{
          if(k===backup())throw Error('隔离写回后退出');
          remove(k);
        });
        assert.throws(()=>restoreAgyReceipt(store,adapter,scope));
        stop.mock.restore();break;
      }
      case'clear':
        if(state.gate==='stale')assert.throws(()=>restoreAgyReceipt(store,adapter,scope));
        else assert.equal(restoreAgyReceipt(store,adapter,scope),sid,why);
        break;
      case'close':{

        const stop=t.mock.method(store,'setSetting',(k:string,value:{state?:string})=>{
          if(k.startsWith('agyRecreation:')&&value?.state==='armed')throw Error('隔离关闭后退出');
          write(k,value);
        });
        await tick();stop.mock.restore();break;
      }
      case'release':case'recreate':
        if(state.disk==='recreated'){
          f.due();runtime.poll();await until(()=>calls('session/new').length===2);
          assert.equal(record().emptyRetryUsed,true,why);
        }else if(state.disk!=='A')await tick();
        break;
      case'lost':wire().disconnect();await idle();break;
      case'resume':
        writable=true;f.setMode('ok');await tick();
        if(state.disk==='resumed'){
          assert.deepEqual(calls('session/resume').map(row=>row.params.sessionId),[sid],why);
          assert.equal(store.peer(target.id).sessionId,sid,why);
        }else assert.equal(calls('session/resume').length,0,why);
        break;
      case'retire':{
        const hosts=(broker as unknown as {formationHosts:RoomFormationHosts}).formationHosts;
        await hosts.observe({peer:f.sender,room,attachable:[],previous:[{peer:target,membership:member}],
          policy:{host:'agy',installed:true,enabled:true,canAttach:true,canCreate:true}});
        assert.equal(!!detachedFormationLaunch(store,target.id),state.disk!=='retired',why);break;
      }
      case'unknown':{
        unknown=f.send().id;
        const copy=store.rooms.deliveryFor(unknown,target.id)!;
        assert.ok(store.rooms.claim(copy,'unknown-copy'));
        store.rooms.transition(copy,'unknown');break;
      }
      case'takeover':store.setSetting('takeover:'+target.id,{state:'held'});break;
      case'diskSid':writable=true;files.set({...record(),sessionId:sid});break;
      case'stale':files.set({...record(),generation:'replacement',sessionId:'unrelated'});break;
      default:assert.fail(why);
    }
    assert.equal(calls('session/new').length,1+state.starts,why);
    assert.equal(calls('session/prompt').length,0,why);
    assert.equal(!!backup(),state.vault==='A',why);
    if(state.gate==='stale')assert.equal(record().sessionId,'unrelated',why);
    else if(state.disk==='closed')assert.equal(record().phase,'closed',why);
    else if(state.disk==='A')assert.equal(record().sessionId,sid,why);
    else if(state.disk==='G')assert.equal(record().sessionId,undefined,why);
    assert.equal(recreation(store,scope)?.state,['pending','armed'].includes(state.permit)?state.permit:undefined,why);
    if(unknown){
      const copy=store.rooms.deliveryFor(unknown,target.id)!;
      assert.equal(copy.state,'unknown',why);assert.equal(copy.attempts,1,why);
    }
  }
});
