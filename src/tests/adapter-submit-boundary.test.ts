import test from 'node:test';
import assert from 'node:assert/strict';
import { CodexAdapter } from '../hosts/codex/adapter.js';
import { ClaudeAdapter } from '../hosts/claude/adapter.js';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Store } from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import { temporary } from './support/temporary.js';
import { beginNativeLaunch, nativeOwnership, forgetNativeOwnership, saveNativeOwnership } from '../process/owned-native.js';
import { registration } from './support/registration.js';
import {overrideEnvironment} from './support/environment.js';

for(const disable of [undefined,'connect','thread/start','thread/name/set'])test('新 Codex 后台只在真实原生变更前执行守卫，关闭状态不会穿过异步边界：'+disable,async t=>{
  const home=temporary(t),adapter=new CodexAdapter(DEFAULT_CONFIG,home),store=new Store(':memory:'),peer=store.placeholder('codex',home),calls:string[]=[];
  t.after(()=>{adapter.close();store.close();});
  adapter.ensureEndpoint=async()=>{calls.push('endpoint');return'ws://127.0.0.1:1234';};
  adapter.connect=async()=>{await Promise.resolve();if(disable==='connect')adapter.setEnabled(peer,undefined,false);return{request:async(method:string)=>{calls.push(method);if(disable===method)adapter.setEnabled(peer,undefined,false);if(method==='thread/start')return{thread:{id:'created',cwd:home},approvalPolicy:'never',approvalsReviewer:'user',sandbox:{type:'dangerFullAccess'}};return{data:[]};}} as any;};
  const create=adapter.create(peer,undefined,async()=>{calls.push('guard');},'bypass');
  if(disable){
    await assert.rejects(create,{code:'member_disabled'});
    const expected=disable==='connect'?['endpoint']:['endpoint','guard','thread/start',...(disable==='thread/name/set'?['guard','thread/name/set']:[]),'thread/delete','thread/loaded/list'];
    assert.deepEqual(calls,expected);
  }else{assert.equal((await create).sessionId,'created');assert.deepEqual(calls,['endpoint','guard','thread/start','guard','thread/name/set','guard','thread/settings/update']);}
});

test('新 Claude 后台直接进入带守卫的创建流程，不预查全部原生会话',async t=>{
  const home=temporary(t),store=new Store(':memory:'),peer=store.placeholder('claude',home),adapter=new ClaudeAdapter({...DEFAULT_CONFIG,claudeBinary:process.execPath,claudeHome:home},home);
  t.after(()=>{adapter.close();store.close();});
  writeFileSync(path.join(home,'.claude.json'),JSON.stringify({bypassPermissionsModeAccepted:true}),'utf8');
  let lists=0;adapter.list=async()=>{lists++;throw new Error('不应预查会话');};
  await assert.rejects(adapter.create(peer,()=>{throw new Error('创建守卫已执行');}),/创建守卫已执行/);
  assert.equal(lists,0);
});

test('已有 Claude 启动记录的异步核验期间关闭成员，不能继续认领后台',async t=>{
  const home=temporary(t),store=new Store(':memory:'),peer=store.placeholder('claude',home),adapter=new ClaudeAdapter({...DEFAULT_CONFIG,claudeBinary:process.execPath,claudeHome:home},home);
  t.after(()=>{const binding=nativeOwnership(home,peer.id);if(binding)forgetNativeOwnership(binding);adapter.close();store.close();});
  await beginNativeLaunch(home,peer,home);
  adapter.list=async()=>{await Promise.resolve();adapter.setEnabled(peer,undefined,false);return[];};
  await assert.rejects(adapter.create(peer),{code:'member_disabled'});
});

for(const source of ['首次转后台','已停止的作业','原生归属','重启预检','协调器启动记录'])test('POSIX Claude 恢复只给首次转后台的会话指定持久地址：'+source,{skip:process.platform==='win32'},async t=>{
  const home=temporary(t),configHome=path.join(home,'claude'),projects=path.join(configHome,'projects'),program=path.join(home,'claude.cjs'),argumentsFile=path.join(home,'arguments.json');
  const sessionId='00000000-0000-4000-8000-000000000001';
  mkdirSync(projects,{recursive:true});writeFileSync(path.join(projects,sessionId+'.jsonl'),'','utf8');
  writeFileSync(program,`const args=process.argv.slice(2);if(args[0]==='--version')console.log('2.1.332 (Claude Code)');else if(args.at(-1)==='--nxbridge-capability-probe'){console.error("error: unknown option '--nxbridge-capability-probe'");process.exitCode=1;}else{require('node:fs').writeFileSync(${JSON.stringify(argumentsFile)},JSON.stringify({args,sandbox:process.env.IS_SANDBOX}));process.exitCode=1;}`,'utf8');
  const store=new Store(':memory:'),peer={...store.placeholder('claude',home),sessionId},adapter=new ClaudeAdapter({...DEFAULT_CONFIG,claudeHome:configHome,claudeBinary:program},home);
  t.after(()=>{adapter.close();store.close();});
  if(source==='已停止的作业')adapter.list=async()=>[{kind:'background',state:'stopped',id:'00000000',sessionId}];
  if(source==='原生归属')saveNativeOwnership({...await beginNativeLaunch(home,peer,configHome),phase:'bound',handle:'00000000'});
  if(source==='重启预检')await adapter.preflightRestart(peer,{...registration('claude',sessionId).endpoint,peerId:peer.id,configHome,active:true,seenAt:Date.now()});
  const affinity=source==='协调器启动记录'?{configHome,nativeLaunchId:'original-launch'}:undefined;
  t.after(overrideEnvironment({IS_SANDBOX:'0'}));delete process.env.IS_SANDBOX;
  const mode=source==='原生归属'?'bypassPermissions':source==='已停止的作业'?'auto':source==='首次转后台'?'plan':undefined;
  const endpoint={...registration('claude',sessionId).endpoint,peerId:peer.id,configHome,active:false,seenAt:Date.now(),
    nativePermission:{mode,permission:'bypass' as const,observedAt:Date.now()},
    ...(source==='重启预检'?{nativeDecision:{bash:'allow' as const,observedAt:Date.now()}}:{})};
  await assert.rejects(adapter.wake({...peer,permission:'bypass'},endpoint,undefined,undefined,{...affinity,ownedAutonomous:source==='协调器启动记录'}));
  const {args,sandbox}=JSON.parse(readFileSync(argumentsFile,'utf8')) as {args:string[];sandbox?:string};
  assert.equal(sandbox,process.platform==='linux'&&process.geteuid?.()===0&&mode!=='plan'?'1':undefined);
  if(source!=='首次转后台'){
    assert.deepEqual(args,['--resume',sessionId,'--bg']);
    return;
  }
  assert.deepEqual(args.slice(0,4),['--resume',sessionId,'--bg','--messaging-socket-path']);
  const address=args[4]!;
  assert.match(path.basename(address),/^ci-[a-f0-9]{16}\.sock$/);
  assert.equal(path.dirname(address),path.join(home,'run'));
  assert.equal(lstatSync(path.dirname(address)).mode&0o777,0o700);
  assert.ok(Buffer.byteLength(address)<=103);
});
