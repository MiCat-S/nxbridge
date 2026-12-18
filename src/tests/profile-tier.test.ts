import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {fixture} from './support/broker-fixture.js';

function setup(t:TestContext){
  t.mock.timers.enable({apis:['Date'],now:1700000000000});
  const {broker,store,c,x}=fixture(t);
  store.pair(c.id,x.id);
  store.updatePeer(x.id,{owner:'nxbridge',state:'ready'});
  const profiles=broker.profiles,peer=()=>store.peer(x.id);
  return {profiles,peer,store,view:()=>profiles.view(peer(),{diagnostics:true})};
}

test('排队超过五分钟后才生效的档位仍有完整提示期，后续回读不延长',t=>{
  const {profiles,peer,view}=setup(t);
  profiles.set(peer(),{serviceTier:'fast'});
  t.mock.timers.tick(86400000);
  assert.ok(profiles.applied(peer(),{serviceTier:null}));
  assert.equal(view().tier_notice?.reported,null);
  t.mock.timers.tick(299999);
  assert.ok(profiles.readback(peer(),{serviceTier:'default'}));
  assert.equal(view().tier_notice?.reported,'standard');
  t.mock.timers.tick(1);
  assert.equal(view().tier_notice,undefined);
  assert.equal(view().tier_diagnostic?.saved,'default');
});

test('旧记录缺少档位时间时沿用原选择起点，新的明确选择可再次提示',t=>{
  const {profiles,peer,store,view}=setup(t);
  profiles.set(peer(),{serviceTier:'fast'});
  assert.ok(profiles.applied(peer(),{serviceTier:null}));
  store.setSetting('partnerProfile:'+peer().id,{...profiles.intent(peer()),tier:undefined});
  t.mock.timers.tick(300000);
  assert.ok(profiles.readback(peer(),{serviceTier:'default'}));
  assert.equal(view().tier_notice,undefined);
  assert.equal(view().tier_diagnostic?.saved,'default');
  profiles.set(peer(),{serviceTier:'fast'});
  assert.ok(profiles.applied(peer(),{serviceTier:'default'}));
  assert.equal(view().tier_notice?.reported,'standard');
});

test('首次档位回报已相符或首轮已结束，迟到的差异只更新诊断',t=>{
  const {profiles,peer,view}=setup(t);
  for(const first of ['priority',null]){
    profiles.set(peer(),{serviceTier:'fast'});
    assert.ok(profiles.applied(peer(),{serviceTier:first}));
    if(first===null)profiles.tierEnded(peer());
    profiles.observed(peer(),{serviceTier:'default'});
    profiles.observed(peer(),{serviceTier:null});
    assert.equal(view().tier_notice,undefined);
    assert.equal(view().tier_diagnostic?.saved,'default');
  }
});
