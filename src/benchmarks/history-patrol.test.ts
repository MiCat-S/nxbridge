import assert from 'node:assert/strict';
import {appendFileSync,statSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {BrokerTraffic} from '../broker/health/broker-traffic.js';
import type {WakeScanCheckpoint} from '../hosts/codex/codex-turn-evidence.js';
import {withWindowsIdentitySession} from '../process/windows/windows-identity-session.js';
import {Store} from '../storage/store.js';
import {temporary} from '../tests/support/temporary.js';
import {measure} from './metrics.js';
import {coordinator,seedLive} from './roster.js';
import {modWindow,scheduled} from './workload.js';

function history(home:string,id:string,turn:string){
  const file=path.join(home,id+'.jsonl'),timestamp=new Date().toISOString();
  const row=(type:string,payload:object)=>JSON.stringify({timestamp,type,payload})+'\n';
  const event=(type:string,turn_id:string)=>row('event_msg',{type,turn_id});
  writeFileSync(file,row('session_meta',{id,cwd:home})+event('task_started',turn),{flag:'wx'});
  const chunk=Buffer.from(row('response_item',{type:'function_call_output',call_id:'work',output:'x'.repeat(32*1024)}).repeat(32));
  for(let i=0;i<64;i++)appendFileSync(file,chunk);
  return file;
}

function modelLogs(db:DatabaseSync,threads:string[]){

  db.exec(`PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,
      process_uuid TEXT,feedback_log_body TEXT);
    CREATE INDEX by_thread ON logs(thread_id,ts DESC,ts_nanos DESC,id DESC)`);
  db.prepare(`WITH RECURSIVE history(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM history WHERE n<20000)
    INSERT INTO logs(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body)
    SELECT CASE n%64 WHEN 0 THEN ? WHEN 1 THEN ? ELSE 'other' END,'codex_core::session',n,0,'pid:0:past',
      hex(zeroblob(1450)) FROM history`).run(...threads);
}


test('长历史巡检覆盖未决唤醒、待核实子结果、工具等待和静默轮次',async t=>{
  assert.ok(process.env.NXBRIDGE_PROCESS_REGISTRY,'请通过 tools/run-tests.mjs 运行');
  const home=temporary(t),key=process.platform==='win32'?'USERPROFILE':'HOME',prior=process.env[key];
  process.env[key]=home;
  try{
    await withWindowsIdentitySession(home,async()=>{
      const store=Store.openBroker(path.join(home,'nxbridge.db')),logsFile=path.join(home,'logs_2.sqlite');
      const db=new DatabaseSync(logsFile);
      let f:ReturnType<typeof coordinator>|undefined;
      try{
        const {shape,pollers,busy,checkQueue}=await seedLive(home,store);
        const fixture=f=coordinator(home,store,true),{broker,codex}=fixture;
        const {traffic}=broker as unknown as {traffic:BrokerTraffic};
        const windows=pollers.map(id=>modWindow(broker,id));
        await broker.pump();
        for(const read of windows)await read('status');
        modelLogs(db,busy.map(row=>row.threadId));
        const walBytes=statSync(logsFile+'-wal').size;
        assert.ok(walBytes>80_000_000);
        for(const [i,{id,threadId,turnId,sender}] of busy.entries()){
          const {address}=sender,peer=store.peer(id);
          const file=history(home,threadId,turnId);
          store.setSetting('codexTranscript:'+id,{sessionId:threadId,file});
          codex.notifyTurn(threadId,turnId,sender,'started');
          assert.equal(store.peer(id).state,'busy');
          assert.equal(broker.health.get(address,threadId)?.turnId,turnId);
          const ledger=broker.subagentCompletions;
          if(i===0){
            codex.emit('native',{address,sender,message:{method:'item/started',params:{threadId,turnId,item:{id:'tool',type:'commandExecution'}}}});
            store.setSetting('subagentCompletions:'+id,{scope:ledger.context(peer),seen:[],pending:[],
              wake:{id:'first',channel:'queue',own:true,keys:[],state:'submitted',at:Date.now(),turnId}});
          }else{
            ledger.record(peer,'agent','child-turn','/root/child',file);
            const reservation=ledger.reserve(peer,'queue');
            assert.ok(reservation);
            ledger.outcome(peer,reservation,'queued');
          }
        }
        const [wake,child]=busy;
        const connect=codex.connect.bind(codex);
        codex.connect=async address=>{
          const row=busy.find(value=>value.runtime.endpoint===address);
          if(!row)return connect(address);
          const {threadId,turnId}=row;
          const item=row===wake?{type:'commandExecution',id:'tool',status:'inProgress'}:{type:'agentMessage',id:'message'};
          return {request:async(method?:string)=>{
            if(method==='thread/read')return{thread:{id:threadId,status:{type:'active'},path:path.join(home,threadId+'.jsonl')}};
            if(method==='thread/turns/list')return{data:[{id:turnId,status:'inProgress'}]};
            if(method==='thread/items/list')return{data:[{turnId,item}]};
            throw Error('意外的模拟请求 '+method);
          }};
        };
        const before=traffic.snapshot(),instrumented=process.env.NXBRIDGE_BENCH==='profile';
        let polls=0;
        const metrics=await measure(home,instrumented,()=>scheduled(fixture,async()=>{
          const start=performance.now();
          for(let slot=0;slot<26;slot++){
            await delay(Math.max(0,start+slot*2500+500-performance.now()));
            const read=windows[slot%windows.length]!;
            await read('status');await read('monitor');polls++;
          }
        }),!instrumented&&['win32','linux'].includes(process.platform));
        const patrols=traffic.snapshot().patrols-before.patrols;
        const scan=store.setting<{checkpoint:WakeScanCheckpoint}>('codexWakeScan:'+wake!.id)?.checkpoint;
        t.diagnostic(JSON.stringify({phase:'liveHistory',os:process.platform,shape,walBytes,patrols,polls,offset:scan?.position.offset,metrics}));
        checkQueue();
        assert.ok(patrols>=12&&scan&&scan.position.offset>0);
        assert.equal(broker.health.get(wake!.runtime.endpoint,wake!.threadId)?.state,'waitingTool');
        assert.equal(broker.subagentCompletions.status(store.peer(child!.id))?.unconfirmed,1);
        assert.deepEqual(broker.subagentCompletions.wakeTurns(store.peer(wake!.id)),[wake!.turnId]);
        assert.equal(codex.dispatch.size,0);
      }finally{
        try{await f?.broker.stop();}finally{db.close();store.close();}
      }
    });
  }finally{if(prior===undefined)delete process.env[key];else process.env[key]=prior;}
});
