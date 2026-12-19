import assert from 'node:assert/strict';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Store} from '../storage/store.js';
import {storeWork} from '../shared/workload.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

interface Frame {liveA:number;liveB:number;allA:number;allB:number}
for(const [name,frames] of modelTraces<Frame>('roomRoster'))
test('房间成员名单逐帧对照 Quint '+name,t=>{
  const tmp=temporaryDirectory(),file=join(tmp.directory,'rooms.db'),store=Store.openBroker(file);
  t.after(async()=>{store.close();await tmp.cleanup();});
  const db=store['db'],peer=store.register(registration('codex','x'));
  db.exec("INSERT INTO rooms(id,kind,created_at) VALUES('a','room',1),('b','room',1)");
  const move="UPDATE room_members SET room_id='b' WHERE id='m'";
  const stamp=(id:string,all=false)=>store.rooms.members(id,all)[0]?.joinedAt??0;
  const check=(state:Frame,event:string)=>store.withObservation(()=>{
    const liveA=stamp('a'),liveB=stamp('b');
    assert.deepEqual({liveA,liveB,allA:stamp('a',true),allB:stamp('b',true)},state,event);
    const before=storeWork.obsHit;
    const visible=store.rooms.members('a');
    if(visible[0])visible[0].joinedAt=99;
    assert.equal(stamp('a'),liveA,event);
    assert.equal(stamp('b'),liveB,event);
    assert.equal(storeWork.obsHit-before,3,'重复读取应复用当前名单，包括空名单');
  });
  for(const {event,state} of frames){
    switch(event){
      case 'empty':case 'rollback':break;
      case 'join':db.prepare("INSERT INTO room_members(id,room_id,peer_id,joined_at) VALUES('m','a',?,1)").run(peer.id);break;
      case 'edit':db.exec("UPDATE room_members SET joined_at=2 WHERE id='m'");break;
      case 'leave':db.exec("UPDATE room_members SET left_at=3 WHERE id='m'");break;
      case 'return':db.exec("UPDATE room_members SET left_at=NULL WHERE id='m'");break;
      case 'move':db.exec(move);break;
      case 'delete':db.exec("DELETE FROM room_members WHERE id='m'");break;
      case 'archive':db.exec("UPDATE rooms SET archived=1 WHERE id='a'");break;
      case 'restore':db.exec("UPDATE rooms SET archived=0 WHERE id='a'");break;
      case 'cascade':db.exec("DELETE FROM rooms WHERE id='a'");break;
      case 'savepoint':
        store.transaction(()=>{
          assert.throws(()=>store.transaction(()=>{db.exec(move);check(state,event);throw Error('撤回移动');}),/撤回移动/);
        });
        continue;
      case 'external':{
        const writer=new DatabaseSync(file);
        try{writer.exec(move);}finally{writer.close();}
        break;
      }
      default:assert.fail(event);
    }
    check(state,event);
  }
});

test('成员离开和重入保留资格顺序，只重读受影响的名单，外层回滚撤回临时修改',t=>{
  const store=Store.openBroker(':memory:');
  t.after(()=>store.close());
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x'));
  const other=store.register(registration('codex','other')),rooms=store.rooms;
  const a=rooms.create([c.id,x.id],{now:1}),b=rooms.create([other.id],{now:1});
  const ids=(room:string,all=false)=>rooms.members(room,all).map(row=>row.id);
  const old=store.withObservation(()=>{ids(b.id);return ids(a.id);});
  rooms.leave(a.id,c.id,undefined,2);
  const fresh=rooms.join(a.id,c.id,undefined,3);
  assert.notEqual(fresh.id,old[0]);
  store.withObservation(()=>{
    const before=storeWork.obsHit;
    ids(b.id);
    assert.equal(storeWork.obsHit-before,1,'未变化的房间应跨观察复用');
    assert.deepEqual(ids(a.id),[old[1],fresh.id]);
    assert.deepEqual(ids(a.id,true),[...old,fresh.id]);
  });
  assert.throws(()=>store.transaction(()=>{
    rooms.leave(a.id,x.id,undefined,4);
    assert.deepEqual(ids(a.id),[fresh.id]);
    throw Error('撤回离房');
  }),/撤回离房/);
  assert.deepEqual(store.withObservation(()=>ids(a.id)),[old[1],fresh.id]);
});
