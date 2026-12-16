import assert from 'node:assert/strict';
import {appendFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {zstdCompressSync} from 'node:zlib';
import {catchUpCodexHistory,readCodexHistory} from '../hosts/codex/codex-history.js';
import {readCodexTurnEvidence} from '../hosts/codex/codex-turn-evidence.js';
import {temporary} from './support/temporary.js';

const MiB=1024*1024,id='image-history',callId='nxbridge-receipt';
const line=(payload:object,type='response_item',sequence=0)=>JSON.stringify({
  timestamp:new Date(100+sequence).toISOString(),type,payload,metadata:{history_sequence:sequence},
})+'\n';
const header=line({id},'session_meta');
const call=line({type:'function_call',call_id:callId,name:'receive_messages',namespace:'nxbridge'},'response_item',1);
const token={id:'batch',anchor:'正文😀'};
const text=(value:unknown)=>({type:'input_text',text:JSON.stringify(value)});
const image=(bytes:number)=>({image_url:'data:image/png;base64,'+'A'.repeat(bytes),type:'input_image'});

const output=(bytes:number,extra:object={})=>line({output:[
  text({room_receipt:token,messages:[{message_id:'one'}],notices:[{notice_id:'notice'}]}),
  image(bytes),{type:'input_image',file_id:'native-upload'},
  text({messages:[{message_id:'one'},{message_id:'two'}]}),
],id:'item',call_id:callId,type:'function_call_output',...extra},'response_item',2);
const receipts=(turnId:string)=>['one','notice','one','two'].map((messageId,index)=>({
  messageId,turnId,callId,itemId:'item',...(index<2?{roomReceipt:token}:{}),
}));

test('大图跨批只发布完整行，按旧游标和检查点续读仍保留重复编号的顺序及各自令牌',async t=>{
  t.mock.method(performance,'now',()=>0);
  const file=path.join(temporary(t),'live.jsonl');
  writeFileSync(file,header);
  const {cursor}=await readCodexHistory(file,id,{tail:true});
  const large=output(8*MiB);
  appendFileSync(file,call+large.slice(0,-1));
  const first=await readCodexHistory(file,id,{cursor});
  assert.equal(first.scanning,true);assert.equal(first.bytesRead,8*MiB);
  assert.deepEqual(first.receipts,[]);assert.equal(first.cursor?.offset,Buffer.byteLength(header+call));
  const partial=await readCodexHistory(file,id,{cursor});
  assert.equal(partial.pending,true);assert.equal(partial.scanning,undefined);
  assert.deepEqual(partial.receipts,[]);assert.equal(partial.complete,false);
  const {checkpoint}=await readCodexHistory(file,id,{checkpoint:true});
  assert.ok(checkpoint);assert.equal(checkpoint.cursor.offset,Buffer.byteLength(header+call));
  assert.equal(checkpoint.outputs.length,0);
  appendFileSync(file,'\n');
  const complete=await readCodexHistory(file,id,{cursor});
  assert.equal(complete.complete,true);assert.deepEqual(complete.receipts,receipts('persisted-history'));
  assert.equal((await readCodexHistory(file,id,{cursor})).bytesRead,0);
  const repaired=await readCodexHistory(file,id,{checkpoint:true,resume:checkpoint});
  assert.deepEqual(repaired.receipts,complete.receipts);
  appendFileSync(file,call);
  assert.deepEqual((await readCodexHistory(file,id,{cursor})).receipts,[],'晚到的重号调用撤销原有证据');
});

test('按时间回看及压缩历史共用大图归属规则，压缩帧完整后才能认领',async t=>{
  t.mock.method(performance,'now',()=>0);
  const file=path.join(temporary(t),'archive.jsonl');
  const source=header+line({type:'task_started',turn_id:'turn'},'event_msg')+call+output(8*MiB);
  writeFileSync(file,source);
  const seeking=await readCodexHistory(file,id,{since:101});
  assert.equal(seeking.scanning,true);assert.equal(seeking.cursor,undefined);
  const full=await catchUpCodexHistory(file,id,101);
  assert.equal(full.complete,true);assert.deepEqual(full.receipts,receipts('turn'));
  const archive=path.join(path.dirname(file),'cold.jsonl.zst'),compressed=zstdCompressSync(Buffer.from(source));
  writeFileSync(archive,compressed);
  const cold=await readCodexHistory(archive,id,{since:101});
  assert.equal(cold.complete,true);assert.equal(cold.cursor,undefined);assert.deepEqual(cold.receipts,full.receipts);
  assert.equal((await readCodexHistory(archive,id)).bytesRead,0);
  writeFileSync(archive,compressed.subarray(0,-1));
  const truncated=await readCodexHistory(archive,id);
  assert.equal(truncated.status,'unavailable');assert.deepEqual(truncated.receipts,[]);
});

test('大图跨过尾窗时补回整组回执，不扩大普通回看范围或推进主扫描游标',async t=>{
  t.mock.method(performance,'now',()=>0);
  const file=path.join(temporary(t),'tail.jsonl');
  writeFileSync(file,header+line({type:'task_started',turn_id:'turn'},'event_msg'));
  const padding=line({type:'agent_message',message:'a'.repeat(MiB)},'event_msg');
  for(let n=0;n<34;n++)appendFileSync(file,padding);
  appendFileSync(file,call.replace(callId,'older')+
    line({type:'function_call_output',call_id:'older',output:{messages:[{message_id:'outside'}]}})+call+output(8*MiB));
  const recent=await catchUpCodexHistory(file,id,101);
  assert.equal(recent.complete,false);assert.equal(recent.cursor,undefined);
  assert.deepEqual(recent.receipts,receipts('persisted-history'));
  appendFileSync(file,call);
  assert.deepEqual((await catchUpCodexHistory(file,id,101)).receipts.map(r=>r.messageId),[]);
});

test('反向找轮已结束后追加大图，尾窗仍可补证，不把早先普通结果带入',async t=>{
  t.mock.method(performance,'now',()=>0);
  const file=path.join(temporary(t),'append-tail.jsonl');
  writeFileSync(file,header+line({type:'task_started',turn_id:'turn'},'event_msg'));
  assert.equal((await readCodexHistory(file,id,{since:101})).complete,true);
  const padding=line({type:'agent_message',message:'a'.repeat(MiB)},'event_msg');
  for(let n=0;n<40;n++)appendFileSync(file,padding);
  appendFileSync(file,call.replace(callId,'old')+
    line({type:'function_call_output',call_id:'old',output:{messages:[{message_id:'outside'}]}})+call+output(6*MiB));
  const recent=await catchUpCodexHistory(file,id,101);
  assert.equal(recent.complete,false);
  assert.ok(recent.cursor&&recent.cursor.offset<34*MiB);
  assert.deepEqual(recent.receipts,receipts('persisted-history'));
});

test('超限、损坏、重复归属字段及错序的图片记录不能确认取件',async t=>{
  t.mock.method(performance,'now',()=>0);
  const dir=temporary(t),large=output(2*MiB);
  const invalid=[
    call+output(8*MiB+256*1024),
    call+output(2*MiB,{extra:'a'.repeat(2*MiB)}),
    call+large.replace('"id":"item"','"call_id":"other","id":"item"'),
    call+large.replace('"input_image"','"input_audio"'),
    call+large.slice(0,-2)+'!\n',
    call+large.replace('base64,AAAA','base64,AA=A'),
    call+large.replace('"id":"item"','"namespace":"other","id":"item"'),
    large+call,call+large+large,
  ];
  for(const [index,body] of invalid.entries()){
    const file=path.join(dir,index+'.jsonl');
    writeFileSync(file,header+body);
    let value=await readCodexHistory(file,id);
    if(value.scanning)value=await readCodexHistory(file,id);
    assert.deepEqual(value.receipts,[],String(index));
    if(index<6)assert.equal(value.complete,false,String(index));
  }
});

test('大图整行与扣除 URL 后的上限独立且均含等号',async t=>{
  t.mock.method(performance,'now',()=>0);
  const dir=temporary(t);
  const make=(size:number,extra:string)=>line({type:'function_call_output',call_id:callId,
    output:[image(size),text({messages:[{message_id:'edge'}]}),image(4)],extra});
  const retained=Buffer.byteLength(make(0,''))-1-2*Buffer.byteLength(image(0).image_url)-4;
  const filler='a'.repeat(2*MiB-retained);
  const encoded=8*MiB+256*1024-Buffer.byteLength(make(0,filler))+1;
  assert.equal(encoded%4,0);
  for(const [name,size,extra] of [['exact',encoded,filler],['line',encoded+4,filler.slice(3)],['text',encoded-4,filler+'b']] as const){
    const file=path.join(dir,name+'.jsonl');
    writeFileSync(file,header+call+make(size,extra));
    const result=await catchUpCodexHistory(file,id,0);
    assert.equal(result.complete,name==='exact',name);
    assert.deepEqual(result.receipts.map(r=>r.messageId),name==='exact'?['edge']:[],name);
  }
});

test('空闲直注的大图保留下一轮的采样水位，不从其他工具的输出建立关联',async t=>{
  t.mock.method(performance,'now',()=>0);
  const dir=temporary(t),turn_id='next';
  const continuation=line({type:'task_started',turn_id},'event_msg',3)+
    JSON.stringify({type:'response_item',payload:{type:'reasoning'},timestamp:new Date(104).toISOString(),
      metadata:{history_sequence:4,sampled_through_sequence:2}})+'\n'+line({type:'task_complete',turn_id},'event_msg',5);
  for(const foreign of [false,true]){
    const file=path.join(dir,String(foreign)+'.jsonl');
    writeFileSync(file,header+call+output(5*MiB,foreign?{namespace:'other'}:{})+continuation);
    const evidence=await readCodexTurnEvidence(file,id);
    assert.deepEqual(evidence.turns[0]?.sampledInjection,foreign?undefined:{
      messageId:'receipt',itemId:'item',historySequence:2,sampledThroughSequence:2,
    });
  }
});
