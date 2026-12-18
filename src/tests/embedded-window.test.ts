import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {retireExitedCodexWindows} from '../broker/lifecycle/embedded-window.js';
import {generationFormat,type probeProcesses} from '../process/process.js';
import {Store} from '../storage/store.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

type Status={active:boolean;bound:boolean;state:string;interrupted:boolean};
type View={older:Status;newer:Status;probed:number};
type Identity=Parameters<typeof probeProcesses>[0][number];
type Verdict=Awaited<ReturnType<typeof probeProcesses>>[number];
type Outcome=Verdict|'bothDead';
type Reply=(outcome:Outcome)=>void;

for(const [name,frames] of modelTraces<View>('embeddedWindow'))
test('同一会话的 Codex 前台窗口分别核验退出：'+name,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});

  const signals:number[]=[];
  t.mock.method(process,'kill',(pid:number,signal?:string|number)=>{if(signal!==0)signals.push(pid);return true;});
  const store=new Store(':memory:'),sessionId='same-session',configHome=process.cwd();
  const first:Identity={pid:4101,procStart:'101'},second:Identity={pid:4201,procStart:'202',generationFormat};
  const input=(native:Identity,kind:'root'|'fork')=>registration('codex',sessionId,{
    kind,state:'busy',endpoint:{mode:'embedded',address:'',epoch:'embedded:'+native.pid+':'+native.procStart+':'+sessionId,
      ...native,configHome,bridge:{pid:native.pid+1,procStart:'303'},
      ...(kind==='root'?{processKind:'foreground' as const}:{})}});
  let stopped=false,probed=0,pending:{done:Promise<void>;reply:Reply}|undefined;
  t.after(async()=>{
    try{pending?.reply('unknown');await pending?.done;}
    finally{store.close();}
  });
  let older=store.register(input(first,'fork'));
  const newer=store.register(input(second,'root'));
  assert.notEqual(older.id,newer.id);
  const status=(id:string):Status=>{
    const peer=store.peer(id),routes=store.endpoints(id);
    assert.equal(peer.sessionId,sessionId);
    assert.equal(routes.length,1);
    if(!routes[0]!.active)assert.ok(store.bindings.known(id,sessionId));
    return{active:routes[0]!.active,bound:!!store.bindings.current(id),state:peer.state,interrupted:peer.pauseReason==='interrupted'};
  };


  async function begin(peerId?:string){
    let hold!:(reply:Reply)=>void,requested=false;
    const reached=new Promise<Reply>(resolve=>{hold=resolve;});
    const probe=async(rows:readonly Identity[]):Promise<Verdict[]>=>{
      assert.equal(requested,false,'一次维护应合批核验进程');
      requested=true;
      assert.equal(new Set(rows.map(row=>row.pid)).size,rows.length);
      for(const {pid,procStart,generationFormat} of rows){
        const native=[first,second].find(value=>value.pid===pid);
        assert.ok(native,'应查询原生窗口，不能用桥进程代替');
        assert.equal(procStart,native.procStart);
        assert.equal(generationFormat,native.generationFormat);
      }
      probed+=rows.length;
      const outcome=await new Promise<Outcome>(resolve=>hold(resolve));
      return rows.map(row=>outcome==='bothDead'?'dead':row.pid===first.pid?outcome:'alive');
    };
    const peers=new Map(store.peers().map(peer=>[peer.id,peer]));
    const done=retireExitedCodexWindows(store,peers,store.endpoints(peerId),()=>stopped,probe);
    const reply=await Promise.race([reached,done.then(()=>undefined)]);
    assert.ok(reply,'维护应合批查询可核验的窗口');
    return{done,reply};
  }

  for(const {event,state} of frames){
    switch(event){
      case 'init':break;
      case 'days':t.mock.timers.tick(3*86_400_000);break;
      case 'probe':pending=await begin();break;
      case 'alive':case 'unknown':case 'dead':case 'bothDead':
        assert.ok(pending);pending.reply(event);await pending.done;pending=undefined;break;
      case 'interrupt':store.updatePeer(older.id,{state:'paused',pauseReason:'interrupted'});break;
      case 'pausedExit':{
        const paused=await begin(older.id);
        paused.reply('dead');await paused.done;
        break;
      }
      case 'adopt':{
        const provisionalId=older.id,target=store.savePeer({...older,id:randomUUID(),state:'offline'});
        older=store.adopt(target.id,input(first,'fork'),provisionalId);
        assert.equal(store.getPeer(provisionalId),undefined);
        break;
      }
      case 'reconnect':{
        const original=store.endpoint(older.id)!;
        store.deactivate(older.id,original.epoch);store.saveEndpoint(original);
        assert.notEqual(store.endpoint(older.id)?.deliveryRevision,original.deliveryRevision);
        break;
      }
      case 'rebind':{
        const route=store.endpoint(older.id)!;
        const lease=store.bindings.activate({host:'codex',configHome,pid:first.pid,procStart:first.procStart},older.id,sessionId,'renew');
        store.saveEndpoint({...route,bindingEpoch:lease.epoch});
        break;
      }
      case 'mismatch':store.saveEndpoint({...store.endpoint(older.id)!,procStart:'999'});break;
      case 'join':store.pair(store.register(registration('claude','partner')).id,older.id);break;
      case 'transition':store.bindings.save({...store.bindings.current(older.id)!,transitioning:true});break;
      case 'stop':stopped=true;break;
      default:assert.fail('未知窗口事件 '+event);
    }
    assert.deepEqual({older:status(older.id),newer:status(newer.id),probed},state,event);
  }
  assert.deepEqual(signals,[]);
});

test('退出核验在取样和返回时都排除空租约代次及原生身份冲突',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const register=(pid:number,tag:'both'|'outer'|'native'='both')=>{
    const procStart=String(pid),sessionId='window-'+pid;
    const native:Identity={pid,procStart,generationFormat:tag==='outer'?undefined:generationFormat};
    const {id}=store.register(registration('codex',sessionId,{state:'busy',endpoint:{
      mode:'embedded',address:'',epoch:'embedded:'+pid+':'+procStart+':'+sessionId,configHome:process.cwd(),
      pid,procStart,generationFormat:tag==='native'?undefined:generationFormat,native}}));
    return{id,native,route:store.endpoint(id)!};
  };
  const empty=register(5101),pid=register(5102),start=register(5103),format=register(5104);
  const invalid=[empty,pid,start,format],matching=register(5107);
  const valid=[register(5105,'outer'),register(5106,'native'),matching];
  const samples:Identity[][]=[];
  const probe=async(rows:readonly Identity[]):Promise<Verdict[]>=>{
    samples.push([...rows].sort((a,b)=>a.pid-b.pid).map(({pid,procStart,generationFormat})=>({pid,procStart,generationFormat})));
    if(samples.length===1){

      store.bindings.save({...store.bindings.current(empty.id)!,epoch:''});
      store.saveEndpoint({...empty.route,bindingEpoch:''});
      store.saveEndpoint({...pid.route,native:{...pid.native,pid:6102}});
      store.saveEndpoint({...start.route,native:{...start.native,procStart:'other'}});
      store.saveEndpoint({...format.route,native:{...format.native,
        generationFormat:generationFormat==='linux-starttime'?'win-filetime':'linux-starttime'}});
    }
    return rows.map(row=>samples.length===1&&row.pid===matching.native.pid?'alive':'dead');
  };
  for(let round=0;round<2;round++){
    const peers=new Map(store.peers().map(peer=>[peer.id,peer]));
    await retireExitedCodexWindows(store,peers,store.endpoints(),()=>false,probe);
  }
  assert.deepEqual(samples,[[...invalid,...valid].map(window=>window.native),[matching.native]]);
  for(const {id} of invalid){
    assert.equal(store.peer(id).state,'busy');
    assert.ok(store.endpoint(id)?.active&&store.bindings.current(id));
  }
  for(const {id} of valid)assert.equal(store.peer(id).state,'offline');
});
