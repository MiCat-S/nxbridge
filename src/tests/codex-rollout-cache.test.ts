import assert from 'node:assert/strict';
import fs,{appendFileSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import test from 'node:test';
import {readCodexHistory} from '../hosts/codex/codex-history.js';
import {RolloutCache,RolloutFrames,scanRollout} from '../hosts/codex/codex-rollout.js';
import {readSessionProfile,recordedTakeoverModelSettings} from '../hosts/codex/codex-session-profile.js';
import {catchUpCodexTurnEvidence,readCodexTurnEvidence} from '../hosts/codex/codex-turn-evidence.js';
import {temporary} from './support/temporary.js';

const row=(type:string,payload:object,at=0)=>JSON.stringify({type,payload,timestamp:new Date(at).toISOString()})+'\n';
const call=(call_id:string,name='nxbridge.receive_messages')=>row('response_item',{type:'function_call',call_id,name});
const output=(call_id:string)=>row('response_item',{type:'function_call_output',call_id,output:{messages:[{message_id:call_id}]}});
const turn=(turn_id:string,at:number)=>row('event_msg',{type:'task_started',turn_id},at)+
  call(turn_id)+output(turn_id)+row('event_msg',{type:'task_complete',turn_id},at+1);

test('轮询 26 份会话时切换工作视图、轮次和起始时间不重读旧记录',async t=>{
  t.mock.method(performance,'now',()=>0);
  const dir=temporary(t),files=Array.from({length:26},(_,index)=>{
    const id='session-'+index,file=path.join(dir,id+'.jsonl');
    writeFileSync(file,row('session_meta',{id,source:{agent:id}})+row('turn_context',{permission_profile:{type:'disabled'}})+
      row('response_item',{type:'message',text:'x'.repeat(4096)})+turn('first',100)+turn('second',200));
    return{file,id};
  });
  for(const {file,id} of files){
    const profile=await readSessionProfile(file,id);
    assert.ok(profile.verified&&profile.complete);
    assert.ok(!('rolloutWork' in profile)&&!('source' in profile.meta));
    assert.deepEqual((await readCodexHistory(file,id,{since:101})).calls,['first','second']);
    assert.deepEqual((await catchUpCodexTurnEvidence(file,id,undefined,['first'])).completedTargets,['first']);
  }
  const read=fs.read;let bytes=0;
  t.mock.method(fs,'read',((...args:any[])=>{bytes+=args[3];return Reflect.apply(read,fs,args);}) as typeof read);
  syncBuiltinESMExports();
  try{
    for(const {file,id} of files){
      const work=await readSessionProfile(file,id,{trackWork:true});
      assert.equal(work.meta.source.agent,id);
      assert.equal(work.rolloutWork?.turnOffset,work.offset);
      assert.ok(Object.isFrozen(work.settings.permissionProfile));
      const recent=await readCodexHistory(file,id,{since:201});
      assert.equal(recent.bytesRead,0);assert.deepEqual(recent.receipts.map(item=>item.messageId),['second']);
      const target=await catchUpCodexTurnEvidence(file,id,undefined,['second']);
      assert.equal(target.bytesRead,0);assert.deepEqual(target.completedTargets,['second']);
    }
    assert.equal(bytes,0);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
  const {file,id}=files[0]!,previous=await readSessionProfile(file,id,{trackWork:true}),suffix=turn('third',300);
  appendFileSync(file,suffix);
  const [plain,work]=await Promise.all([readSessionProfile(file,id),readSessionProfile(file,id,{trackWork:true})]);
  assert.ok(!('rolloutWork' in plain));assert.equal(plain.offset,work.offset);
  assert.equal(previous.rolloutWork?.turnOffset,previous.offset);
  assert.equal(work.rolloutWork?.turnOffset,previous.offset+Buffer.byteLength(suffix));
  const [wide,narrow]=await Promise.all([readCodexHistory(file,id,{since:101}),readCodexHistory(file,id,{since:301})]);
  assert.deepEqual(wide.calls,['first','second','third']);assert.deepEqual(narrow.calls,['third']);
  assert.equal(wide.bytesRead,Buffer.byteLength(suffix));assert.equal(narrow.bytesRead,0);
});

test('长会话超过一万六千个调用和两兆字符仍然增量续读，保留早期重号与冻结配置',async t=>{
  t.mock.method(performance,'now',()=>0);
  const id='large',file=path.join(temporary(t),id+'.jsonl'),text='x'.repeat(2*1024*1024+1);
  const settings={model:'original',collaboration_mode:{settings:{model:'original',developer_instructions:text}}};
  const answer={type:'AgentMessage',phase:'final_answer',id:'answer',content:[{type:'Text',text}]};
  writeFileSync(file,row('session_meta',{id})+row('turn_context',settings)+
    Array.from({length:16500},(_,i)=>call('cmd-'+i,'exec_command')).join('')+
    row('event_msg',{type:'task_started',turn_id:'work'},100)+
    row('event_msg',{type:'item_completed',turn_id:'work',thread_id:id,item:answer},101)+
    row('event_msg',{type:'task_complete',turn_id:'work'},102));
  const profile=await readSessionProfile(file,id);
  assert.ok(profile.complete&&profile.verified&&Object.isFrozen(profile.settings.collaborationMode.settings));
  const changed=recordedTakeoverModelSettings(profile,{...profile,settings:{model:'new'}});
  assert.equal(changed.settings.collaborationMode.settings.model,'new');
  assert.equal(profile.settings.collaborationMode.settings.model,'original');
  assert.ok((await readSessionProfile(file,id))===profile);
  assert.ok((await readCodexHistory(file,id)).complete);
  assert.equal((await readCodexHistory(file,id)).bytesRead,0);
  const turns=await readCodexTurnEvidence(file,id);
  assert.equal(turns.turns[0]?.final?.text.length,text.length);
  assert.equal((await readCodexTurnEvidence(file,id)).bytesRead,0);
  const suffix=call('cmd-0')+output('cmd-0')+call('new')+output('new');
  appendFileSync(file,suffix);
  const next=await readCodexHistory(file,id);
  assert.equal(next.bytesRead,Buffer.byteLength(suffix));
  assert.deepEqual(next.receipts.map(item=>item.messageId),['new']);
  assert.equal((await readCodexTurnEvidence(file,id)).bytesRead,Buffer.byteLength(suffix));
  const advanced=await readSessionProfile(file,id);
  assert.ok(advanced.settings.collaborationMode===profile.settings.collaborationMode);
});

test('扫描器共享容量，优先保留未完成的游标和最近命中的索引',()=>{

  const a=new RolloutCache<number>(),b=new RolloutCache<number>(),weight=48*1024*1024;
  try{
    a.set('hot',1,false,weight);b.set('old',2,false,weight);
    assert.equal(a.get('hot'),1);
    b.set('progress',3,true,weight);
    assert.equal(b.get('old'),undefined);assert.equal(a.get('hot'),1);
    a.set('new',4,false,weight);
    assert.equal(a.get('hot'),undefined);assert.equal(b.get('progress'),3);
    b.set('progress',3,false,512);
    a.set('hot',1,false,weight);
    assert.equal(a.get('new'),4);assert.equal(b.get('progress'),3);
  }finally{
    a.delete('hot');a.delete('new');b.delete('old');b.delete('progress');
  }
});

test('起始时间越过已查范围时补读，同毫秒的前轮回执和更早的损坏不能混淆',async t=>{
  const id='scope',file=path.join(temporary(t),id+'.jsonl');
  writeFileSync(file,row('session_meta',{id})+'{"broken":\n'+turn('first',100)+turn('second',200));
  const read=(since:number)=>readCodexHistory(file,id,{since});
  assert.deepEqual((await read(201)).calls,['second']);
  assert.deepEqual((await read(200)).calls,['first','second']);
  const damaged=await read(100);
  assert.equal(damaged.complete,false);
  const later=await read(201);
  assert.equal(later.complete,true);assert.deepEqual(later.calls,['second']);
});

test('取件扫描只保留普通调用的冲突信息，孤立输出及跨次重号不能伪造回执',async t=>{
  const id='conflicts',file=path.join(temporary(t),id+'.jsonl');
  writeFileSync(file,row('session_meta',{id})+call('ordinary','exec_command')+output('ordinary')+
    call('reused','exec_command')+output('orphan')+call('valid')+output('valid')+output('nxbridge-unknown'));
  const first=await readCodexHistory(file,id);
  assert.deepEqual(first.calls,['valid','nxbridge-unknown']);
  assert.deepEqual(first.receipts.map(item=>item.messageId),['valid']);
  appendFileSync(file,call('reused')+output('reused')+call('orphan')+output('orphan')+call('valid','exec_command'));
  const next=await readCodexHistory(file,id);
  assert.equal(next.complete,true);assert.deepEqual(next.receipts,[]);
  const later=await readCodexHistory(file,id,{cursor:first.cursor});
  assert.deepEqual(later.receipts.map(item=>item.messageId),['reused','orphan']);
  assert.deepEqual((await readCodexHistory(file,id,{cursor:next.cursor})).receipts,[]);
});

test('跨块多字节行和下批半行不引用下一次填充的扫描缓冲区',async()=>{
  const text='a'.repeat(65535)+'中'+'b'.repeat(65536)+'\n'+'半行\n',bytes=Buffer.from(text);
  const frames=new RolloutFrames(0),buffers=new Set<Buffer>(),lines:string[]=[];
  const scan=(end:number)=>scanRollout(async(start,length,scratch)=>{
    const target=scratch??Buffer.allocUnsafe(length);
    buffers.add(target);bytes.copy(target,0,start,start+length);return target.subarray(0,length);
  },frames,end,frame=>{if(frame.kind==='line')lines.push(frame.bytes.toString('utf8'));});
  await scan(bytes.length-2);
  assert.equal(buffers.size,1);
  for(const buffer of buffers)buffer.fill(0);
  await scan(bytes.length);
  assert.equal(lines.join('\n')+'\n',text);
});
