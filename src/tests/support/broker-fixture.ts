import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { Store } from '../../storage/store.js';
import {effectReader} from '../../storage/effect-scope.js';
import type {PairIssue} from '../../broker/pairing/pair-anomalies.js';
import { Broker, type Adapters } from '../../broker/coordinator.js';
import type {BrokerLifecycleCoordinator} from '../../broker/lifecycle/coordinator.js';
import {DEFAULT_CONFIG} from '../../config/defaults.js';
import {type BridgeConfig} from '../../types.js';
import type { ResourceHealth } from '../../broker/health/resource-health.js';
import {atomicJson} from '../../shared/files.js';
import { FakeAdapter } from './fake-adapter.js';
import { registration } from './registration.js';
import { temporaryDirectory } from './temporary.js';


export function lifecycle(broker:Broker):BrokerLifecycleCoordinator{return (broker as unknown as {memberLifecycle:BrokerLifecycleCoordinator}).memberLifecycle;}

export function seedPairIssues(store:Store,id:string,issues:PairIssue[]){
  const effect=effectReader(store,store.pairFor(id)!.id,id).capture();
  if(!effect)throw Error('配对测试需要当前成员与端点范围');
  store.setSetting('pairIssues:'+id,{scope:JSON.stringify(effect),issues,notices:[]});
}

export function fixture(t:TestContext,overrides:Partial<BridgeConfig>={},resources?:ResourceHealth,legacy=false,storage:'memory'|'disk'='memory'){
  const tmp=temporaryDirectory(),home=tmp.directory,source=storage==='disk'?path.join(home,'nxbridge.db'):':memory:';
  const store=legacy?Store.openLegacyFixture(source):new Store(source);
  const codex=new FakeAdapter(),claude=new FakeAdapter();
  const broker=new Broker(store,{...DEFAULT_CONFIG,implicit:'never',codexBinary:process.execPath,claudeBinary:process.execPath,codexHome:home,claudeHome:home,...overrides},{codex,claude} as unknown as Adapters,home,undefined,undefined,resources);
  t.after(async()=>{await broker.stop();store.close();await tmp.cleanup();});
  const claudeInput=registration('claude','c');claudeInput.endpoint.configHome=home;
  mkdirSync(path.join(home,'sessions'),{recursive:true});atomicJson(path.join(home,'sessions',process.pid+'.json'),{sessionId:claudeInput.sessionId,pid:process.pid,procStart:claudeInput.endpoint.procStart});
  const c=store.register(claudeInput),x=store.register(registration('codex','x'));
  return{store,broker,c,x,codex,claude};
}
