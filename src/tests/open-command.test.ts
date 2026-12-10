import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {defaultOpenTarget} from '../app/commands/open-command.js';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {overrideEnvironment} from './support/environment.js';
import {temporary} from './support/temporary.js';

async function fakeBroker(t:TestContext,candidates:unknown):Promise<void>{
  const home=temporary(t);await ensureHome(home);
  t.after(overrideEnvironment({NXBRIDGE_HOME:home}));
  const server=await listenBroker(home,async method=>method==='ping'?{pid:process.pid}:method==='open.candidates'?candidates:{});
  t.after(()=>server.close());
  const tty=Object.getOwnPropertyDescriptor(process.stdin,'isTTY');
  Object.defineProperty(process.stdin,'isTTY',{value:false,configurable:true,writable:true});
  t.after(()=>{if(tty)Object.defineProperty(process.stdin,'isTTY',tty);else delete (process.stdin as {isTTY?:boolean}).isTTY;});
}

const member=(member_id:string,host:string,cwd:string)=>({member_id,name:host==='codex'?'Codex':'Claude',host,cwd});

test('协调器按终端默认范围列出可打开成员：房间内的非子代理成员都在，带宿主区分',async t=>{
  const {store,broker,c,x}=fixture(t);store.pair(c.id,x.id);
  const list=async()=>(await broker.dispatch('open.candidates',{cwd:c.cwd}) as any).members.map((row:any)=>row.member_id+':'+row.host).sort();
  assert.deepEqual(await list(),[c.id+':claude',x.id+':codex'].sort());
  const c2=store.register(registration('claude','other-c',{cwd:path.resolve('/other')})),x2=store.register(registration('codex','other-x',{cwd:c2.cwd}));
  assert.equal((await list()).length,2);
  store.pair(c2.id,x2.id);
  assert.deepEqual(await list(),[c.id+':claude',x.id+':codex',c2.id+':claude',x2.id+':codex'].sort());
  await assert.rejects(broker.dispatch('open',{host:'codex'}),{code:'target_required'});
});

test('多个同宿主成员时列出每个成员和 --member，不默认打开任何一个',async t=>{
  await fakeBroker(t,{candidates:[],members:[member('x1','codex','/work/a'),member('x2','codex','/work/b'),member('c1','claude','/work/a')]});
  await assert.rejects(defaultOpenTarget('codex'),(error:any)=>{
    assert.equal(error.code,'target_required');
    assert.match(error.message,/Codex「Codex」 · \/work\/a：--member x1/);assert.match(error.message,/Codex「Codex」 · \/work\/b：--member x2/);
    assert.doesNotMatch(error.message,/c1/);
    return true;
  });
  assert.deepEqual(await defaultOpenTarget('claude'),{});
});

test('只有一个成员或旧协调器没有成员列表时交给协调器解析，等待人工的唯一 Codex 仍直接选中',async t=>{
  await t.test('single',async t=>{await fakeBroker(t,{candidates:[],members:[member('x1','codex','/work/a')]});assert.deepEqual(await defaultOpenTarget('codex'),{});});
  await t.test('old broker',async t=>{await fakeBroker(t,{candidates:[]});assert.deepEqual(await defaultOpenTarget('codex'),{});});
  await t.test('needs human',async t=>{
    await fakeBroker(t,{candidates:[{member_id:'x2',name:'Codex',partner_name:'Claude',session_id:'s',cwd:'/work/b'}],members:[member('x1','codex','/work/a'),member('x2','codex','/work/b')]});
    assert.deepEqual(await defaultOpenTarget('codex'),{peer_id:'x2'});
  });
});
