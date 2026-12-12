import assert from 'node:assert/strict';
import {mkdirSync,statSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import {constants,zstdCompressSync} from 'node:zlib';
import {readCodexRolloutHeader,RolloutFrames,scanZstdRollout} from '../hosts/codex/codex-rollout.js';
import {readAppliedSessionSettings,readSessionProfile,verifyRestartProfileCurrent} from '../hosts/codex/codex-session-profile.js';
import {temporary} from './support/temporary.js';
import {registration} from './support/registration.js';
import {codexRolloutForkParent} from '../hosts/codex/codex-lineage.js';
import {sessionWriterVersion} from '../hosts/session-launch.js';
import {readTakeoverPolicy} from '../hosts/codex/codex-takeover-permission.js';

const id='archive';
const row=(type:string,payload:object)=>JSON.stringify({type,payload})+'\n';
const meta=row('session_meta',{id,cli_version:'0.177.3',cwd:process.cwd()});
const settings=(model:string)=>row('event_msg',{type:'thread_settings_applied',thread_id:id,thread_settings:{model}});

test('冷读压缩历史沿用原始字节偏移和身份，物化后只能凭明文核验新设置',async t=>{
  const file=path.join(temporary(t),'rollout-time-archive.jsonl'),archive=file+'.zst';
  const text=meta+settings('旧')+row('response_item',{type:'message',text:'长'.repeat(1500000)})+settings('最后');
  writeFileSync(archive,zstdCompressSync(text));
  const profile=await readSessionProfile(archive,id);
  assert.ok(profile.verified&&profile.complete);
  assert.equal(profile.file,file);
  assert.equal(profile.settingsOffset,Buffer.byteLength(text));
  assert.equal(profile.settings.model,'最后');
  assert.equal((await readCodexRolloutHeader(archive,id))?.meta.cli_version,'0.177.3');
  assert.equal((await readSessionProfile(archive,'其他')).verified,false);
  assert.equal((await readSessionProfile(file,id)).readFailure,'missing');
  assert.deepEqual(await verifyRestartProfileCurrent(profile,{allowCompressed:true}),profile);
  await assert.rejects(readAppliedSessionSettings(archive,id),{code:'policy_verification_failed'});
  writeFileSync(file,text+settings('新'),'utf8');
  assert.equal((await readAppliedSessionSettings(file,id,profile.offset)).settings.model,'新');
  assert.equal((await readSessionProfile(archive,id)).settings.model,'新');
});

test('原生逻辑路径可识别压缩分叉父链和写入版本，明文出现后不再沿用旧父链',async t=>{
  const home=temporary(t),session=randomUUID(),parent=randomUUID(),dir=path.join(home,'sessions');
  mkdirSync(dir);
  const file=path.join(dir,'rollout-time-'+session+'.jsonl'),input=registration('codex',session);
  input.endpoint.configHome=home;input.endpoint.nativeSession={transcriptPath:file};
  writeFileSync(file+'.zst',zstdCompressSync(row('session_meta',{id:session,forked_from_id:parent,cli_version:'0.177.3'})));
  assert.deepEqual(await codexRolloutForkParent(input),{parents:[parent]});
  assert.equal(await sessionWriterVersion('codex',home,session),'0.177.3');
  await assert.rejects(readTakeoverPolicy(file+'.zst',session),{code:'policy_unverified'});
  writeFileSync(file,row('session_meta',{id:session}),'utf8');
  assert.deepEqual(await codexRolloutForkParent(input),{parents:[]});
});

test('截断校验尾、错误校验和及附加帧不能沿用首帧身份或旧设置',async t=>{
  const archive=path.join(temporary(t),'archive.jsonl.zst');
  const data=zstdCompressSync(meta+settings('旧'),{params:{[constants.ZSTD_c_checksumFlag]:1}});
  const corrupt=Buffer.from(data);corrupt[corrupt.length-1]=corrupt.at(-1)!^1;
  writeFileSync(archive,data);
  assert.ok((await readSessionProfile(archive,id)).verified);
  for(const invalid of [data.subarray(0,-1),corrupt,Buffer.concat([data,zstdCompressSync(settings('新'))])]){
    writeFileSync(archive,invalid);
    assert.equal((await readSessionProfile(archive,id)).verified,false);
    assert.equal(await readCodexRolloutHeader(archive,id),undefined);
  }
});

test('解码期间可取消，明文在读取中出现时废弃压缩快照',async t=>{
  const file=path.join(temporary(t),'archive.jsonl'),archive=file+'.zst';
  const data=zstdCompressSync(meta+settings('旧')+row('response_item',{text:'a'.repeat(1024*1024)}));
  writeFileSync(archive,data);
  const controller=new AbortController(),reading=readSessionProfile(archive,id,{signal:controller.signal});
  controller.abort();
  await assert.rejects(reading,{name:'AbortError'});
  await assert.rejects(scanZstdRollout(archive,statSync(archive,{bigint:true}),async(i,n)=>data.subarray(i,i+n),new RolloutFrames(0),()=>{
    writeFileSync(file,meta+settings('新'),'utf8');return false;
  }),{code:'history_changed'});
});
