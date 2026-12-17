import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {Store} from '../storage/store.js';
import {recordSessionHistory,sessionHistoryKey} from '../broker/recovery/session-history.js';
import {takeoverTranscript} from '../broker/recovery/takeover-transcript.js';
import type {Takeover} from '../broker/recovery/takeover.js';
import type {Host} from '../types.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

function fixture(t:TestContext,host:Host){
  const home=fs.realpathSync.native(temporary(t)),store=new Store(':memory:');t.after(()=>store.close());
  const sessionId='takeover-history',input=registration(host,sessionId);
  if(host==='agy')input.endpoint.mode='agy-acp';
  else input.endpoint.configHome=home;
  const peer=store.register(input),endpoint=store.endpoint(peer.id)!;
  const lease:Takeover={id:'lease',peerId:peer.id,pairId:'pair',sessionId,startedAt:1,kind:host==='codex'?'remote':'child'};
  if(host==='claude')lease.claude={generation:'gen',ready:true,endpoint};
  else if(host==='agy')lease.agy={configHome:home};
  else lease.endpoint=endpoint;
  const file=host==='codex'?path.join(home,'sessions','2026','rollout-2026-'+sessionId+'.jsonl'):
    host==='claude'?path.join(home,'projects','original',sessionId+'.jsonl'):
    path.join(home,'brain',sessionId,'.system_generated','logs','transcript.jsonl');
  const body=JSON.stringify(host==='codex'?{type:'session_meta',payload:{id:sessionId}}:
    host==='claude'?{type:'user',sessionId}:{type:'USER_INPUT',step_index:0})+'\n';
  fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,body,'utf8');
  return{home,file,body,store,peer,endpoint,lease,sample:()=>takeoverTranscript(store,lease,peer)};
}

for(const host of ['claude','agy','codex'] as const){
  test(host+' 原生记录稳定可复测，增长、同名等长替换和不可读路径打断静默',async t=>{
    const f=fixture(t,host),before=await f.sample();
    assert.ok(before);assert.equal(before.file,fs.realpathSync.native(f.file));
    assert.deepEqual(await f.sample(),before);
    fs.appendFileSync(f.file,'{}\n','utf8');
    const grown=await f.sample();assert.ok(grown);assert.notEqual(grown.stamp,before.stamp);
    const old=f.file+'.old';fs.renameSync(f.file,old);fs.copyFileSync(old,f.file);
    const replaced=await f.sample();assert.ok(replaced);assert.notEqual(replaced.stamp,grown.stamp);
    fs.truncateSync(f.file);assert.equal(await f.sample(),undefined);
    fs.unlinkSync(f.file);assert.equal(await f.sample(),undefined);
    fs.mkdirSync(f.file);assert.equal(await f.sample(),undefined);
  });

  test(host+' 不接受其他成员、会话、目录穿越和偏离原库的目录链接',async t=>{
    const f=fixture(t,host);
    assert.equal(await takeoverTranscript(f.store,f.lease,{...f.peer,id:'other'}),undefined);
    assert.equal(await takeoverTranscript(f.store,f.lease,{...f.peer,sessionId:'other'}),undefined);
    const unsafe='../'+f.lease.sessionId;
    assert.equal(await takeoverTranscript(f.store,{...f.lease,sessionId:unsafe},{...f.peer,sessionId:unsafe}),undefined);
    const base=path.dirname(f.file),outside=path.join(temporary(t),'outside');
    fs.renameSync(base,outside);fs.symlinkSync(outside,base,process.platform==='win32'?'junction':'dir');
    assert.equal(await f.sample(),undefined);
  });
}

for(const host of ['codex','claude'] as const){
  test(host+' 无登记时拒绝同名歧义，已登记文件丢失或身份不符时不能借用副本',async t=>{
    const f=fixture(t,host),copy=path.join(path.dirname(f.file),'..','other',path.basename(f.file));
    fs.mkdirSync(path.dirname(copy));fs.copyFileSync(f.file,copy);
    assert.equal(await f.sample(),undefined);
    f.endpoint.nativeSession={transcriptPath:f.file};
    assert.ok(await f.sample());
    fs.writeFileSync(f.file,f.body.replace(f.lease.sessionId,'different'),'utf8');assert.equal(await f.sample(),undefined);
    fs.unlinkSync(f.file);assert.equal(await f.sample(),undefined);
  });

  test(host+' 可复用原历史凭据和链接库，替换整库后原凭据失效',async t=>{
    const f=fixture(t,host),directory=path.dirname(path.dirname(f.file)),moved=path.join(temporary(t),'moved');
    fs.renameSync(directory,moved);fs.symlinkSync(moved,directory,process.platform==='win32'?'junction':'dir');
    recordSessionHistory(f.store,f.peer,f.endpoint,f.file);
    const key=sessionHistoryKey(f.peer.id),proof=f.store.setting(key);assert.ok(proof);
    const observed=await f.sample();assert.equal(observed?.file,fs.realpathSync.native(f.file));
    fs.renameSync(moved,moved+'.old');fs.mkdirSync(path.dirname(f.file.replace(directory,moved)),{recursive:true});
    fs.writeFileSync(f.file,f.body,'utf8');assert.equal(await f.sample(),undefined);
    assert.deepEqual(f.store.setting(key),proof);
  });
}

test('AGY 优先完整记录，简版和完整版任一继续写入都改变样本',async t=>{
  const f=fixture(t,'agy'),full=path.join(path.dirname(f.file),'transcript_full.jsonl');
  const earlier=new Date(2026,5,1),later=new Date(earlier.getTime()+60_000);
  fs.utimesSync(f.file,earlier,earlier);
  const normal=await f.sample();assert.ok(normal);
  assert.equal(normal.modifiedAt,earlier.getTime());
  fs.copyFileSync(f.file,full);
  fs.utimesSync(full,earlier,earlier);
  const first=await f.sample();assert.ok(first);assert.equal(first.file,full);assert.notEqual(first.stamp,normal.stamp);
  fs.appendFileSync(f.file,'{}\n','utf8');
  fs.utimesSync(f.file,later,later);
  const second=await f.sample();assert.ok(second);assert.notEqual(second.stamp,first.stamp);
  assert.equal(second.modifiedAt,later.getTime());
  fs.appendFileSync(full,'{}\n','utf8');
  const latest=new Date(later.getTime()+60_000);
  fs.utimesSync(full,latest,latest);
  const third=await f.sample();assert.ok(third);assert.notEqual(third.stamp,second.stamp);
  assert.equal(third.modifiedAt,latest.getTime());
  fs.unlinkSync(full);fs.mkdirSync(full);assert.equal(await f.sample(),undefined);
});

test('Gemini 会话数据库、日志及旧格式只按原会话的文件版本取样',async t=>{
  const f=fixture(t,'agy'),dir=path.join(f.home,'conversations');
  fs.mkdirSync(dir);
  const earlier=new Date(2026,5,1);
  fs.utimesSync(f.file,earlier,earlier);
  let last=await f.sample();assert.ok(last);
  const unrelated=path.join(dir,'other.db'),future=new Date(earlier.getTime()+86_400_000);
  fs.writeFileSync(unrelated,'另一会话');
  fs.utimesSync(unrelated,future,future);
  assert.deepEqual(await f.sample(),last);
  for(const suffix of ['.db','.db-wal','.db-shm','.pb']){
    const file=path.join(dir,f.lease.sessionId+suffix);
    fs.writeFileSync(file,'记录');
    fs.utimesSync(file,earlier,earlier);
    const created=await f.sample();assert.ok(created);assert.notEqual(created.stamp,last.stamp);
    assert.equal(created.modifiedAt,last.modifiedAt);
    fs.appendFileSync(file,'写入');
    const written=new Date(created.modifiedAt+60_000);
    fs.utimesSync(file,written,written);
    last=await f.sample();assert.ok(last);assert.notEqual(last.stamp,created.stamp);
    assert.equal(last.modifiedAt,written.getTime());
    assert.deepEqual(await f.sample(),last);
  }
  fs.renameSync(dir,dir+'.old');fs.symlinkSync(dir+'.old',dir,process.platform==='win32'?'junction':'dir');
  assert.equal(await f.sample(),undefined);
});

test('Claude 只认根会话，允许复制父历史后在大行之后出现本会话',async t=>{
  const f=fixture(t,'claude'),side=JSON.stringify({type:'user',isSidechain:true,sessionId:f.lease.sessionId})+'\n';
  fs.writeFileSync(f.file,side,'utf8');assert.equal(await f.sample(),undefined);
  const parent=JSON.stringify({type:'user',sessionId:'parent',message:'x'.repeat(100000)})+'\n';
  fs.writeFileSync(f.file,parent+f.body,'utf8');assert.ok(await f.sample());
});

test('Codex 原后台与接手前台原生路径冲突时拒绝采样，其他代次的路径无权改写来源',async t=>{
  const f=fixture(t,'codex'),other=path.join(f.home,'sessions',f.lease.sessionId+'.jsonl');
  fs.copyFileSync(f.file,other);
  f.lease.adopted={endpoint:{...f.endpoint,epoch:'original',nativeSession:{transcriptPath:f.file}}};
  f.endpoint.nativeSession={transcriptPath:other};assert.equal(await f.sample(),undefined);
  f.endpoint.nativeSession=undefined;
  f.store.saveEndpoint({...f.endpoint,epoch:'unrelated',nativeSession:{transcriptPath:other}});
  assert.equal((await f.sample())?.file,fs.realpathSync.native(f.file));
  f.store.setSetting('codexTranscript:'+f.peer.id,{sessionId:f.lease.sessionId,file:other});
  assert.equal(await f.sample(),undefined);
});
