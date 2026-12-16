import assert from 'node:assert/strict';
import {appendFileSync,existsSync,mkdirSync,renameSync,utimesSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {readCodexHistory,type HistoryCursor} from '../hosts/codex/codex-history.js';
import {readCodexPendingTools} from '../hosts/codex/codex-pending-tools.js';
import {readSessionProfile,sessionFile} from '../hosts/codex/codex-session-profile.js';
import {readCodexSubagentContinuation} from '../hosts/codex/codex-subagent-read.js';
import {catchUpCodexTurnEvidence,readCodexRoomHookEvidence} from '../hosts/codex/codex-turn-evidence.js';
import {launchProfiles,launchProfilesFile,type LaunchProfile,type ProfileState} from '../hosts/launch-profiles.js';
import {managedRuntimes,runtimeDirectory,runtimeFile,runtimeFor,type ManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {processRegistryRoot} from '../process/owned-processes.js';
import {pruneDeadProcessRecords} from '../process/process-records.js';
import {codexRoomHookFrame} from '../shared/codex-room-hook-frame.js';

const epoch=Date.UTC(2026,11,1);
const uuid=(n:number)=>'00000000-0000-4000-8000-'+n.toString(16).padStart(12,'0');
const line=(at:number,type:string,payload:object,metadata?:object)=>
  JSON.stringify({timestamp:new Date(at).toISOString(),type,payload,metadata})+'\n';
const event=(at:number,type:string,turn_id:string)=>line(at,'event_msg',{type,turn_id});
const call=(at:number,call_id:string,name='exec_command')=>line(at,'response_item',{type:'function_call',name,call_id,arguments:'{}'});
const output=(at:number,call_id:string,output:string)=>line(at,'response_item',{type:'function_call_output',call_id,output});
const receipt=(at:number,id:string,message_id:string)=>output(at,id,JSON.stringify({messages:[{message_id}]}));

interface Rollout {file:string;id:string;index:number}

function seedRollouts(home:string):Rollout[]{
  const dir=path.join(home,'sessions','2026','12','01');
  mkdirSync(dir,{recursive:true});

  const text='x'.repeat(32*1024);
  const body=Buffer.from(event(epoch,'task_started','bulk')+
    Array.from({length:328},(_,i)=>call(epoch+i,'work-'+i)+output(epoch+i,'work-'+i,text)).join('')+
    event(epoch+500,'task_complete','bulk'));
  return Array.from({length:25},(_,index)=>{
    const id=uuid(index+1),file=path.join(dir,'rollout-2026-12-01T00-00-00-'+id+'.jsonl');
    writeFileSync(file,line(epoch,'session_meta',{id,cwd:home}),{flag:'wx'});
    appendFileSync(file,body);
    return{file,id,index};
  });
}

function advance({file,index}:Rollout,lap:number){
  const at=epoch+lap*1000,turn='delivery-'+lap,active='active-'+lap;
  const message=uuid(at+index),token=uuid(at+100+index),seq=1000+lap*10;
  const text=codexRoomHookFrame({room_id:uuid(100),room_receipt:{id:token,anchor:message},messages:[{message_id:message}]});
  appendFileSync(file,(lap===1?'':output(at-2,'open-'+(lap-1),'done')+event(at-1,'task_complete','active-'+(lap-1)))+
    event(at,'task_started',turn)+call(at+1,'fetch-'+lap,'nxbridge.receive_messages')+receipt(at+2,'fetch-'+lap,message)+
    line(at+3,'response_item',{type:'message',role:'developer',id:'frame-'+lap,content:[{type:'input_text',text}],
      internal_chat_message_metadata_passthrough:{turn_id:turn,content_item_kinds:['hooks.additional_context'],
        content_item_metadata:[{provenance:{type:'harness',hook:true}}]}},{history_sequence:seq})+
    line(at+4,'response_item',{type:'message',role:'assistant',id:'reply-'+lap,phase:'final_answer',content:[{type:'output_text',text:'ok'}],
      internal_chat_message_metadata_passthrough:{turn_id:turn}},{history_sequence:seq+1,sampled_through_sequence:seq})+
    event(at+5,'task_complete',turn)+event(at+6,'task_started',active)+
    line(at+7,'turn_context',{model:'bench-'+lap})+call(at+8,'open-'+lap));
  return{at,turn,active,message,token};
}


async function settle<T>(name:string,read:()=>Promise<T>,done:(value:T)=>boolean):Promise<T>{
  for(let batch=0;batch<64;batch++){
    const value=await read();
    if(done(value))return value;
  }
  throw Error(name+' 未在 64 批内完成');
}

async function observe(home:string,rollout:Rollout,expected:ReturnType<typeof advance>,lap:number){
  const {file,id,index}=rollout,{at,turn,active,message,token}=expected;
  assert.equal(sessionFile(home,id),file);
  for(const trackWork of [false,true]){
    const profile=await readSessionProfile(file,id,{trackWork});
    assert.ok(profile.verified&&profile.complete&&profile.turn?.id===active);
    assert.equal(profile.settings.model,'bench-'+lap);
    if(trackWork)assert.equal(profile.rolloutWork?.lastWorkAt,at+8);
  }

  const since=index%2?at+1:epoch+1;
  const history=await settle('历史回执',()=>readCodexHistory(file,id,{since}),value=>{
    assert.equal(value.status,'supported',value.reason);
    return !!value.complete;
  });
  assert.equal(history.receipts.length,index%2?1:lap);
  assert.equal(history.receipts.at(-1)?.messageId,message);
  assert.equal(history.receipts.at(-1)?.turnId,turn);

  const targets=new Map([[token,turn]]);
  const hooks=await settle('轮次钩子',()=>readCodexRoomHookEvidence(file,id,targets),value=>{
    assert.equal(value.status,'supported',value.reason);
    return value.snapshotComplete;
  });
  assert.ok(hooks.caughtUp,hooks.reason);
  assert.deepEqual(hooks.roomHooks.map(item=>item.token),[{id:token,anchor:message}]);
  const turns=await settle('指定轮次',()=>catchUpCodexTurnEvidence(file,id,undefined,[turn]),value=>value.caughtUp);
  assert.deepEqual(turns.completedTargets,[turn]);
  assert.equal(turns.openTurnId,active);
  const tools=await settle('在途调用',()=>readCodexPendingTools(file,id,active),value=>!!value?.complete);
  assert.deepEqual(tools?.calls,[{id:'open-'+lap,at:at+8}]);
  const continuation=await settle('父轮次',()=>readCodexSubagentContinuation(file,id,[]),value=>!value.scanning);
  assert.ok(continuation.verified&&continuation.openTurnId===active);
}


async function checkBoundaries(home:string,lap:number){
  const id='boundary-'+lap,file=path.join(home,id+'.jsonl');
  const header=line(epoch,'session_meta',{id});
  const prefix=header+event(epoch,'task_started','boundary')+call(epoch,'fetch','nxbridge.receive_messages');
  const read=()=>readCodexHistory(file,id);
  const verify=async(message:string)=>{
    const history=await read();
    assert.ok(history.complete&&history.cursor);
    assert.deepEqual(history.receipts.map(item=>item.messageId),[message]);
    return history.cursor;
  };
  const stale=async(cursor:HistoryCursor)=>{
    const history=await readCodexHistory(file,id,{cursor});
    assert.equal(history.status,'unavailable');
    assert.deepEqual(history.receipts,[]);
  };
  const bytes=Buffer.from(prefix+receipt(epoch,'fetch','原始'));
  const cut=bytes.indexOf('原始')+1;
  writeFileSync(file,bytes.subarray(0,cut),{flag:'wx'});
  const partial=await read();
  assert.ok(partial.pending&&!partial.complete&&!partial.receipts.length);
  appendFileSync(file,bytes.subarray(cut));
  const first=await verify('原始');

  const padding=line(epoch,'event_msg',{type:'agent_message',message:'x'.repeat(256)});
  writeFileSync(file,prefix+receipt(epoch,'fetch','改写')+padding);
  await stale(first);
  const rewritten=await verify('改写');

  writeFileSync(file+'.next',prefix+receipt(epoch,'fetch','轮换')+padding+padding,{flag:'wx'});
  renameSync(file+'.next',file);
  await stale(rewritten);
  const replaced=await verify('轮换');
  writeFileSync(file,header);
  await stale(replaced);
  const truncated=await read();
  assert.ok(truncated.complete&&!truncated.receipts.length);

  appendFileSync(file,call(epoch,'dup')+call(epoch,'dup','nxbridge.receive_messages')+receipt(epoch,'dup','冲突')+
    call(epoch,'gap','nxbridge.receive_messages')+'{"payload":\n'+receipt(epoch,'gap','断裂'));
  const damaged=await read();
  assert.ok(damaged.status==='supported'&&!damaged.complete&&!damaged.receipts.length);
}

export function seedLaunchProfiles(home:string,shape:'files'|'live'){
  const live=shape==='live';
  const env={BENCH_DATA:''};

  const observations=Array.from({length:live?603:484},(_,i):LaunchProfile=>({
    id:uuid(500+i),host:'codex',exe:path.join(home,'codex'),version:'1.0.0',configHome:home,cwd:home,env,
    sourceSession:uuid(1000+i),sourcePid:10000+i,sourceGeneration:String(i),capturedAt:epoch+i,dropped:[],
  }));
  const state:ProfileState={version:1,profiles:observations.slice(live?-68:-1),observations,sourceObservations:live?undefined:observations,preferred:{}};
  const serialize=()=>JSON.stringify(state,null,live?0:2)+'\n';

  const extra=(live?1400000:2500000)-Buffer.byteLength(serialize()),copies=state.profiles.length+observations.length+(state.sourceObservations?.length??0);
  env.BENCH_DATA='x'.repeat(Math.floor(extra/copies));
  writeFileSync(launchProfilesFile(home),serialize()+' '.repeat(extra%copies),{flag:'wx'});
}


export function seedModelLogs(db:DatabaseSync){
  db.exec(`PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,
      process_uuid TEXT,feedback_log_body TEXT);
    WITH RECURSIVE history(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM history WHERE n<11000)
    INSERT INTO logs(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body)
    SELECT 'past-'||(n%375),'codex_core::session',n,0,'pid:0:past',hex(zeroblob(1450)) FROM history;`);
  const insert=db.prepare('INSERT INTO logs(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body) VALUES(?,?,?,?,?,?)');
  return(threadId:string,turnId:string,started:boolean)=>{
    const at=Date.now();
    insert.run(threadId,started?'codex_http_client::client':'codex_core::session',Math.floor(at/1000),(at%1000)*1e6,
      'pid:'+process.pid+':bench',started?`turn{turn.id=${turnId}}:http{api.path="/responses"}: Request completed method=POST status=200`:'增量');
  };
}

function seedProfiles(home:string){
  seedLaunchProfiles(home,'files');

  const runtimes=path.join(home,'runtime-snapshot');
  mkdirSync(runtimeDirectory(runtimes),{recursive:true});
  for(let i=0;i<50;i++){
    const value:ManagedRuntime={id:uuid(i+1),peerId:'peer-'+i,owner:managedMarker(runtimes),kind:'owned',
      state:'ready',endpoint:'ws://127.0.0.1:'+(20000+i),createdAt:epoch+i};
    writeFileSync(runtimeFile(runtimes,value.id),JSON.stringify(value),{flag:'wx'});
  }
  return runtimes;
}

function seedRetired(home:string){
  const registry=path.resolve(home,'processes');
  assert.equal(processRegistryRoot(),registry,'必须使用基准专属的进程记录目录');
  const dir=path.join(registry,'retired');
  mkdirSync(dir,{recursive:true});
  const file=(i:number)=>path.join(dir,uuid(i)+'.json');
  const now=Date.now(),old=now-10*86400000;
  for(let i=0;i<3400;i++){

    const missing=i>=680,retiredAt=missing||i===0?old:now;
    const record={version:1,id:uuid(i),home:missing?path.join(home,'missing-'+i):path.resolve(home),
      role:i%2?'proxy':'host-control',pid:20000+i,generation:String(i),launchId:null,retiredAt,reason:'child-exited'};
    writeFileSync(file(i),JSON.stringify(record),{flag:'wx'});
    if(retiredAt===old)utimesSync(file(i),old/1000,old/1000);
  }
  return async()=>{
    assert.equal(processRegistryRoot(),registry,'基准进程记录目录已改变');
    const result=await pruneDeadProcessRecords(home);
    assert.deepEqual(result.notes,[]);
    assert.ok(!existsSync(file(0))&&existsSync(file(1)),'过期记录未清理或新记录误删');
  };
}

export async function prepareIO(home:string):Promise<()=>Promise<void>>{
  const prune=seedRetired(home),runtimes=seedProfiles(home),rollouts=seedRollouts(home);
  let lap=0;
  return async()=>{
    lap++;

    const advancing=rollouts.map(rollout=>({rollout,expected:advance(rollout,lap)}));
    for(let i=0;i<advancing.length;i+=5){
      await Promise.all(advancing.slice(i,i+5).map(({rollout,expected})=>observe(home,rollout,expected,lap)));
    }
    await checkBoundaries(home,lap);

    for(let i=0;i<12;i++){
      const profiles=launchProfiles(home,'codex');
      assert.equal(profiles.observations.length,484);
      assert.equal(profiles.state.profiles[0]?.sourceSession,uuid(1483));
    }
    assert.equal(managedRuntimes(runtimes).length,50);
    assert.equal(runtimeFor(runtimes,{peerId:'peer-49'})?.value.id,uuid(50));
    await prune();
  };
}
