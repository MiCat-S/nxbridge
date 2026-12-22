import test from 'node:test';
import assert from 'node:assert/strict';
import { brokerCall, listenBroker } from '../ipc/ipc.js';
import {ensureHome} from '../ipc/home.js';
import { temporary } from './support/temporary.js';
import { remainingTime } from '../shared/time-budget.js';
import { ownedDrainWait, ownedGroupState, ownedProcessState, waitForOwnedProcessExit } from '../process/process-stop.js';

test('同一截止点贯穿连接和后续 RPC，先前等待不会重置总预算',async t=>{
  const home=temporary(t);await ensureHome(home);
  let entered!:()=>void,reply:(()=>void)|undefined,now=1000;
  const server=await listenBroker(home,async()=>new Promise<object>(resolve=>{reply=()=>resolve({});entered();}));t.after(()=>server.close());
  t.mock.method(performance,'now',()=>now);t.mock.timers.enable({apis:['setTimeout']});
  const arriving=()=>new Promise<void>(resolve=>{entered=resolve;});
  const advance=(milliseconds:number)=>{now+=milliseconds;t.mock.timers.tick(milliseconds);};
  try{
    const deadline=now+130,firstArriving=arriving(),first=brokerCall('first',{}, {home,start:false,deadline});
    await firstArriving;advance(80);reply!();await first;
    const secondArriving=arriving(),expired=assert.rejects(brokerCall('second',{}, {home,start:false,deadline}),{code:'timeout'});
    await secondArriving;advance(50);await expired;
    assert.throws(()=>remainingTime(deadline,2000),{code:'timeout'});
  }finally{reply?.();t.mock.timers.reset();t.mock.restoreAll();}
});

test('排空复核在慢查询和最后一次等待后仍使用同一截止点',async t=>{
  let wall=10_000,mono=1_000;
  t.mock.method(Date,'now',()=>wall);t.mock.method(performance,'now',()=>mono);
  t.mock.timers.enable({apis:['setTimeout']});
  const drain=ownedDrainWait(wall+600);
  const first=drain.next();mono+=250;wall+=250;t.mock.timers.tick(250);
  const deadline=await first;
  assert.equal(deadline,1600);

  mono+=325;wall+=325;
  assert.equal(remainingTime(deadline,10000),25);
  const last=drain.next();mono+=25;wall+=25;t.mock.timers.tick(25);
  assert.equal(await last,undefined);
  wall-=1000;
  assert.equal(drain.current(),undefined,'时钟回拨不得延长本进程内的排空预算');
  assert.equal(await ownedProcessState({pid:2147483647,startedAt:'gone'},{deadline}),'unknown');
  assert.equal(await ownedGroupState({pid:2147483647,startedAt:'gone'},deadline),'unknown');
});

test('停止后末次查询超时只保留紧邻的同代存活结论，真正无法核验时仍保留归属',async t=>{
  let now=1000;
  t.mock.method(Date,'now',()=>now);t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['setTimeout']});
  for(const [states,code] of [
    [['alive','timeout'],'process_stop_pending'],
    [['timeout'],'process_identity_unknown'],
    [['alive','unknown'],'process_identity_unknown'],
    [['alive','unknown','timeout'],'process_identity_unknown'],
    [['alive','timeout','timeout'],'process_identity_unknown']
  ] as const){
    const end=now+50*(states.length-1)+2;
    let reads=0;
    const waiting=waitForOwnedProcessExit({pid:101,startedAt:'同一代'},end,async(_identity,deadline)=>{
      assert.equal(deadline,end);
      if(reads===states.length-1){
        assert.equal(remainingTime(deadline,2000),2);
        now+=2;
      }
      return states[reads++]!;
    });
    const checked=assert.rejects(waiting,{code});
    for(let i=1;i<states.length;i++){
      await new Promise<void>(resolve=>setImmediate(resolve));
      now+=50;t.mock.timers.tick(50);
    }
    await checked;
    assert.equal(reads,states.length);
  }
});
