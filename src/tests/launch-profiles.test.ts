import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { atomicJson, readJson } from '../shared/files.js';
import { captureUserLaunch, currentLaunchProfileSource, latestLaunchObservations, launchProfileSource, launchProfiles, launchProfilesFile, profileState, setPreferredProfiles, type LaunchProfile, type ProfileState } from '../hosts/launch-profiles.js';
import { removeManagedRuntime, runtimeFor, saveManagedRuntime } from '../hosts/managed-runtimes.js';
import { managedMarker } from '../install/installation.js';
import type { Peer } from '../types.js';
import { temporary } from './support/temporary.js';

function windowProfile(home:string,id:string):LaunchProfile{
  return{id:'共享模板',host:'codex',exe:process.execPath,version:'1.0.0',configHome:home,cwd:home,
    env:{TERM:id},sourceSession:id,sourcePid:123,sourceGeneration:'一',capturedAt:1,dropped:[]};
}

test('启动记录跨巡检核对代次，共用不可变内容，同大小替换、超时和写入前重新读取',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const home=temporary(t),file=launchProfilesFile(home),time=new Date('2026-10-01T00:00:00Z');
  const publish=(id:string)=>{
    atomicJson(file,{version:1,profiles:[windowProfile(home,id)],preferred:{}});
    fs.utimesSync(file,time,time);
  };
  publish('甲');
  const reads=t.mock.method(fs,'readFileSync');syncBuiltinESMExports();t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  const count=()=>reads.mock.calls.filter(call=>call.arguments[0]===file).length;
  const first=profileState(home);
  assert.throws(()=>{first.profiles[0]!.env.TERM='改写';},TypeError);
  first.profiles=[];
  assert.equal(profileState(home).profiles[0]?.env.TERM,'甲');
  assert.equal(count(),1);
  publish('乙');
  assert.equal(profileState(home).profiles[0]?.env.TERM,'乙');
  assert.equal(count(),2);
  await Promise.resolve();
  assert.equal(profileState(home).profiles[0]?.env.TERM,'乙');
  assert.equal(count(),2);
  t.mock.timers.tick(15000);
  assert.equal(profileState(home).profiles[0]?.env.TERM,'乙');
  assert.equal(count(),3);
  setPreferredProfiles(home,{codex:'乙'});
  assert.equal(count(),4);
  assert.equal(profileState(home).preferred.codex,'乙');
  fs.unlinkSync(file);
  assert.deepEqual(profileState(home),{version:1,profiles:[],preferred:{}});
});

test('原生核验期间出现或撤回托管归属时，采集不将后台环境写入用户模板',async t=>{
  const home=temporary(t),id=randomUUID(),native={pid:123,name:'codex',parentPid:1,startedAt:'代次',image:process.execPath};
  const register=(sessionId:string,change:()=>void)=>captureUserLaunch(home,{
    host:'codex',sessionId,nativePid:native.pid,nativeGeneration:native.startedAt,sourcePid:456,sourceGeneration:'入口',
    env:{CODEX_HOME:home,TERM:'后台终端'},
  },{host:'codex',sessionId,cwd:home,owner:'user'} as Peer,native.pid,{
    ancestors:async()=>{change();return[{pid:456,name:'node',parentPid:native.pid,startedAt:'入口'},native];},
    version:async()=>'codex 1.0.0',
  });
  const result=await register('接管',()=>saveManagedRuntime(home,{
    id,owner:managedMarker(home),kind:'owned',state:'ready',createdAt:1,endpoint:'ws://127.0.0.1:12345',pid:native.pid,procStart:native.startedAt,
  }));
  assert.equal(result.owned,true);
  const original=profileState(home);
  assert.deepEqual(original.profiles,[]);
  assert.equal(original.observations?.[0]?.kind,'managed');
  assert.deepEqual(original.observations?.[0]?.env,{});
  await assert.rejects(register('撤回',()=>removeManagedRuntime(runtimeFor(home,{id})!)),{code:'launch_capture_unverified'});
  assert.deepEqual(profileState(home),original);
});

test('启动记录精简后旧版 v1 可直接读取每个窗口环境，降级写回仍保留接手前的独立来源',t=>{
  const home=temporary(t),file=launchProfilesFile(home);
  const windows=Array.from({length:484},(_,i)=>{
    const value=windowProfile(home,'窗口'+i);
    value.env.DATA='x'.repeat(2100);value.sourcePid+=i;
    return value;
  });
  const original=windows[0]!,managed:LaunchProfile={...original,kind:'managed',owned:true,env:{},sourcePid:999,sourceGeneration:'二',capturedAt:2};
  const observations=[...windows.slice(1),managed];
  const state:ProfileState={version:1,profiles:windows.slice(-1),observations,sourceObservations:[original,...observations],preferred:{}};
  atomicJson(file,state);
  const before=fs.statSync(file).size,reads=t.mock.method(fs,'readFileSync');syncBuiltinESMExports();
  try{
    for(let i=0;i<12;i++)assert.equal(launchProfiles(home,'codex').observations.length,484);
    assert.equal(reads.mock.calls.filter(call=>call.arguments[0]===file).length,1);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
  setPreferredProfiles(home,{codex:windows.at(-1)!.sourceSession});
  assert.ok(fs.statSync(file).size<before*0.55);

  const legacy=readJson<ProfileState>(file);
  assert.equal(legacy.version,1);
  assert.deepEqual(legacy.profiles,state.profiles);
  assert.deepEqual(legacy.observations,observations);
  assert.deepEqual(legacy.sourceObservations,[original]);
  const next={...managed,sourcePid:1000,sourceGeneration:'三',capturedAt:3};
  legacy.observations=[...legacy.observations!.filter(row=>row.sourceSession!==next.sourceSession),next];
  atomicJson(file,legacy);
  const upgraded=profileState(home);
  assert.deepEqual(latestLaunchObservations(upgraded).at(-1),next);
  assert.deepEqual(currentLaunchProfileSource(upgraded,'codex',launchProfileSource(original)),original);
  assert.deepEqual(currentLaunchProfileSource(upgraded,'codex',launchProfileSource(managed)),next);
});
