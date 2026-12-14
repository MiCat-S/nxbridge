import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import test from 'node:test';
import {UPGRADE_HOLD_MS,UpgradeFence,verifiedUpgrade} from '../broker/upgrade-fence.js';
import {modelTraces} from './support/model-traces.js';
import {upgradeFixture} from './support/broker-upgrade-fixture.js';

type Frame={phase:string;left:number;a:boolean;b:boolean;other:boolean;sealing:boolean};
for(const [name,frames] of modelTraces<Frame>('upgradeFence'))test('升级停派轨迹 '+name,t=>{
  let now=0,a=false,b=false,other=false,paused=false,sealing=false,sealed=false;
  let intent={buildId:'fixture',createdAt:1},active=true;
  const rooms={handoffReady:()=>!a&&!b&&!other,drain:(value:boolean)=>{paused=value;}};
  const fence=new UpgradeFence('',rooms,()=>active?intent:undefined,()=>{},()=>now);
  t.after(()=>fence.suspend());
  for(const {event,state} of frames){
    switch(event){
      case 'work':if(!paused)a=true;break;
      case 'workB':if(!paused)b=true;break;
      case 'receipt':b=true;break;
      case 'rpc':other=true;break;
      case 'reply':other=false;break;
      case 'settle':a=false;break;
      case 'settleB':b=false;break;
      case 'tick':
        now+=UPGRADE_HOLD_MS/2;
        if(!fence.mayWait())sealing=false;
        break;
      case 'abort':case 'cancel':
        if(event==='cancel')active=false;
        fence.rollback();sealing=false;break;
      case 'replace':active=true;intent={...intent,createdAt:intent.createdAt+1};break;
      case 'poll':fence.beforePoll();break;
      case 'seal':
        if(active){
          sealing=fence.begin(intent);
          if(!sealing&&rooms.handoffReady())sealed=true;
        }
        break;
      case 'commit':if(sealing&&rooms.handoffReady()){sealing=false;sealed=true;}break;
      case 'init':break;
      default:assert.fail(event);
    }
    assert.deepEqual({a,b,other,sealing,sealed},{a:state.a,b:state.b,other:state.other,sealing:state.sealing,sealed:state.phase==='sealed'},event);
    if(!sealed)assert.equal(paused,state.left>0,event);
  }
});

test('交接中止不续期，长任务结束后只发起一次后台恢复，最后一次超时不再停派',t=>{
  let now=0,busy=true,resumes=0,paused=false;
  const intent={buildId:'new',createdAt:42};
  const fence=new UpgradeFence('',{handoffReady:()=>!busy,drain:value=>{paused=value;}},()=>intent,()=>{resumes++;},()=>now);
  t.after(()=>fence.suspend());
  fence.begin(intent);fence.rollback();
  now=119_999;
  assert.ok(fence.begin({...intent}));fence.rollback();
  now++;
  assert.equal(fence.mayWait(),false);
  assert.equal(paused,false);
  now+=12*3600_000;
  assert.equal(fence.begin(intent),false);
  busy=false;fence.beforePoll();fence.beforePoll();
  assert.equal(paused,true);assert.equal(resumes,1);
  now+=120_000;fence.beforePoll();
  assert.equal(fence.mayWait(),false);
  busy=true;fence.beforePoll();busy=false;fence.beforePoll();
  assert.equal(fence.begin(intent),false);
  assert.equal(resumes,1);assert.equal(paused,false);
  assert.equal(fence.begin({...intent,createdAt:43}),true);
});

test('升级登记与入口一致才有资格停派，撤销时自动放行，不需要下一次调用',async t=>{
  const f=await upgradeFixture(t,false);
  const pending=()=>verifiedUpgrade(f.home,'old');
  f.record();assert.equal(pending(),undefined);
  writeFileSync(f.entry,'','utf8');f.publish();
  assert.deepEqual(pending(),f.pending);
  assert.equal(verifiedUpgrade(f.home,f.buildId),undefined);
  let paused=false;
  const fence=new UpgradeFence(f.home,{handoffReady:()=>false,drain:value=>{paused=value;}},pending);
  t.after(()=>fence.suspend());
  t.mock.timers.enable({apis:['setTimeout']});
  fence.begin(f.pending);assert.equal(paused,true);
  f.record(true);assert.equal(pending(),undefined);
  assert.equal(fence.since,undefined);assert.equal(paused,true);
  t.mock.timers.tick(1000);
  assert.equal(paused,false);
  t.mock.timers.reset();
});
