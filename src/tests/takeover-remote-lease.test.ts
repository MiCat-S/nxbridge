import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {Takeovers,type Takeover} from '../broker/recovery/takeover.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {cleanupWindowCompletion,newTakeoverWindow,prepareWindowScope,type WindowProcess} from '../hosts/takeover-window.js';
import {sameWindowProcess} from '../hosts/window-evidence.js';
import {gatedWindow,windowMode} from '../hosts/window-gate.js';
import {generationFormat,probeProcesses} from '../process/process.js';
import {currentWindowScope} from '../process/window-scope.js';
import {Store} from '../storage/store.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {overrideEnvironment} from './support/environment.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {windowRequest} from './support/takeover-controller.js';
import {readOnlyNodeFixture,temporaryDirectory} from './support/temporary.js';

interface Lease {
  mode:string;origin:string;phase:string;record:string;boot:boolean;opaque:boolean;settled:boolean;
  backendDead:boolean;backendClosed:boolean;foregroundClosed:boolean;recovered:boolean;
}
function pause(){
  let resume!:()=>void,entered!:()=>void;
  const reached=new Promise<void>(done=>entered=done),wait=new Promise<void>(done=>resume=done);
  return{reached,resume,hold:()=>{entered();return wait;}};
}


const unmeasured=newTakeoverWindow('gated');

test('无启动门的旧控制器死亡后，迟到的原代次未启动报告不能解除等待',async t=>{
  const {store,c,x}=fixture(t),controller={pid:2147483646,procStart:'旧控制器'};
  const leases=new Takeovers(store,async rows=>rows.map(row=>sameWindowProcess(row,controller)?'dead':'alive'));
  store.pair(c.id,x.id);
  const peer=store.updatePeer(x.id,{owner:'nxbridge',state:'ready'});
  const lease=leases.begin(peer,store.endpoint(x.id),undefined,controller);
  assert.equal(await leases.returned(x.id,lease.id),false);
  assert.equal(await leases.returned(x.id,lease.id,{controller,outcome:'not_started'}),false);
  assert.equal(leases.get(x.id)?.id,lease.id);
  assert.equal(leases.get(x.id)?.window?.notStarted,undefined);
});

for(const outcome of ['waited','not_started'] as const)
test('外窗冲突期间保留启动器一次性回执，不提前归还 '+outcome,async t=>{
  const {store,c,x}=fixture(t);
  store.pair(c.id,x.id);
  const peer=store.updatePeer(x.id,{owner:'nxbridge',state:'ready'});
  const controller={pid:52341,procStart:'原控制器'},entry=outcome==='waited'?{pid:52342,procStart:'同步入口'}:undefined;
  const other={pid:52343,procStart:'外窗'};
  const leases=new Takeovers(store,async rows=>rows.map(row=>row.pid===entry?.pid?'dead':'alive'));
  const lease=leases.begin(peer,store.endpoint(peer.id),undefined,controller);
  store.setSetting('takeover:'+x.id,{...lease,foreign:[other],wait:{reason:'foreign',since:Date.now()},
    window:{...newTakeoverWindow('legacy'),entry,mode:'sync'}});
  const report={controller,entry,outcome};
  assert.equal(await leases.returned(x.id,lease.id,{...report,controller:{...controller,procStart:'错误代次'}}),false);
  const receipt=()=>leases.get(x.id)?.window?.[entry?'waited':'notStarted'];
  assert.equal(receipt(),undefined);
  assert.equal(await leases.returned(x.id,lease.id,report),false);
  assert.equal(receipt(),true);
  assert.equal(leases.wait(x.id)?.reason,'foreign');
  assert.equal(store.events().some(e=>e.type==='takeover.returned'),false);
});

for(const [name,frames] of modelTraces<Lease>('takeoverLease')){
  const last=frames.at(-1)!.state;
  if(last.mode!=='remote')continue;
  const grouped=name==='remoteGroup';
  test('Codex 远程接管的启动与退出证据 '+name,{skip:grouped&&process.platform==='win32'},async t=>{
    await prepareWindowScope();
    if(last.boot&&frames.some(row=>row.event==='reboot')&&!currentWindowScope()){
      t.skip('当前系统不能核实本机启动标识');return;
    }
    const temp=temporaryDirectory(),home=temp.directory,file=path.join(home,'接管.sqlite');
    if(!process.env.NXBRIDGE_TEST_SCOPE||!process.env.NXBRIDGE_PROCESS_REGISTRY)
      t.after(overrideEnvironment({NXBRIDGE_PROCESS_REGISTRY:path.join(home,'registry')}));
    const config={...DEFAULT_CONFIG,implicit:'never' as const,codexHome:home,claudeHome:home,
      codexBinary:process.execPath,claudeBinary:process.execPath};
    const request=await windowRequest(),{controller}=request,sessionId=randomUUID();
    const native={pid:2147483647,procStart:'后台代次',generationFormat};
    const legacy={pid:2147483646,procStart:'旧入口'};
    const opening=pause(),gate=pause(),adapters:FakeAdapter[]=[];
    type Evidence='alive'|'dead'|'unknown';
    let control:Evidence='alive',backend:Evidence='alive',client:Evidence|undefined;
    let entry:WindowProcess|undefined,lease:Takeover|undefined,claimed:Takeover|undefined;
    let openingResult:Promise<{leaseId:string}>|undefined,exit:Promise<number>|undefined;

    const probe:typeof probeProcesses=async rows=>Promise.all(rows.map(async row=>{
      if(sameWindowProcess(row,native))return backend;
      if(sameWindowProcess(row,controller))return control;
      if(sameWindowProcess(row,legacy))return client??'unknown';
      if(client&&sameWindowProcess(row,entry))return client;
      return (await probeProcesses([row]))[0]!;
    }));
    let store=new Store(file);
    const start=()=>{
      const codex=Object.assign(new FakeAdapter(),{captureTakeoverPermission:opening.hold,readProfile:async()=>({model:'原设置'})});
      adapters.push(codex);
      const broker=new Broker(store,config,{codex,claude:new FakeAdapter()} as unknown as Adapters,home);
      const leases=(broker as unknown as {takeovers:Takeovers}).takeovers;
      t.mock.method(leases as unknown as {probe:typeof probeProcesses},'probe',probe);
      return{broker,leases,codex};
    };
    let {broker,leases,codex}=start();
    const ready=path.join(home,'客户端'),done=path.join(home,'可退出');
    t.after(async()=>{
      if(grouped)writeFileSync(done,'');
      opening.resume();gate.resume();
      await openingResult?.catch(()=>{});await exit?.catch(()=>{});
      if(claimed)cleanupWindowCompletion(home,claimed);
      await broker.stop();store.close();await temp.cleanup();
    });
    const restart=async()=>{
      await broker.stop();store.close();store=new Store(file);
      ({broker,leases,codex}=start());
    };
    const sender=store.register(registration('claude','来信方',{cwd:home}));
    const {id}=store.register(registration('codex',sessionId,{cwd:home,endpoint:{
      mode:'app-server',address:'ws://127.0.0.1:9123',epoch:randomUUID(),runtimeId:randomUUID(),configHome:home,
      ...controller,native,
    }}));
    store.updatePeer(id,{owner:'nxbridge',state:'ready'});
    const peer=()=>store.peer(id),held=()=>leases.get(id),route=store.endpoint(id)!;
    const pair=store.pair(sender.id,id);
    const {message}=store.rooms.accept({roomId:pair.id,expectedRevision:store.rooms.room(pair.id)!.revision,
      senderId:sender.id,callId:randomUUID(),body:'原后台已提交',addressees:[{peerId:id,replyRequired:true}]});
    const copy=store.rooms.deliveryFor(message.id,id)!;
    const uncertain=()=>{
      assert.ok(store.rooms.claim(copy,route.epoch));assert.ok(store.rooms.transition(copy,'unknown'));
    };

    if(!frames.some(f=>f.event==='successor'))uncertain();
    const target=()=>({peer_id:id,session_id:sessionId,lease_id:lease!.id});
    const check=()=>lifecycle(broker).returnTakeover(id,lease!.id);
    const report=(fields:object)=>broker.dispatch('open.return',{...target(),...fields});
    const noSpawn=(source:WindowProcess)=>report({window_report:{controller:source,outcome:'not_started'}});
    let opaque=false,token:string|undefined,successor:string|undefined;
    for(const {event,state} of frames){
      const where=name+' / '+event;
      switch(event){
        case'init':break;
        case'importLegacy':
          lease=leases.begin(peer(),route,undefined,controller);
          assert.equal(held()?.window,undefined);break;
        case'remote':
          openingResult=broker.dispatch('open',{host:'codex',peer_id:id,...request}) as Promise<{leaseId:string}>;
          break;
        case'reserve':
          await Promise.race([opening.reached,openingResult!.then(()=>assert.fail('开窗检查完成前已发布租约'))]);
          assert.throws(()=>leases.reserveOpen(id),{code:'foreground_active'});
          assert.equal(held(),undefined);break;
        case'publish':case'publishUnmeasured':{
          opening.resume();
          const {leaseId}=await openingResult!;
          lease=held()!;assert.equal(lease.id,leaseId);assert.equal(lease.window?.protocol,'gated');
          if(event==='publishUnmeasured'){
            assert.ok(unmeasured.localBroker);assert.equal(unmeasured.scope,undefined);
            store.setSetting('takeover:'+id,{...lease,window:unmeasured});
          }
          break;
        }
        case'opaque':opaque=true;break;
        case'claim':{
          if(state.settled){
            await assert.rejects(broker.dispatch('open.claim',{...target(),foreground:controller,window_mode:'direct'}),
              {code:'session_changed'});break;
          }
          if(state.origin==='legacy'){leases.claim(id,lease!.id,legacy);break;}
          const command=opaque?process.execPath:path.join(home,process.platform==='win32'?'codex.exe':'codex');
          if(!opaque)readOnlyNodeFixture(command);
          let args=['-e','0'];
          if(grouped){

            const root=path.join(home,'node_modules','@openai','codex');
            const triple=(process.arch==='arm64'?'aarch64':'x86_64')+(process.platform==='darwin'?'-apple-darwin':'-unknown-linux-musl');
            const binary=path.join(root,'vendor',triple,'bin','codex'),script=path.join(root,'bin','codex.js');
            mkdirSync(path.dirname(binary),{recursive:true});mkdirSync(path.dirname(script));
            readOnlyNodeFixture(binary);
            writeFileSync(path.join(root,'package.json'),JSON.stringify({name:'@openai/codex',bin:{codex:'bin/codex.js'}}));
            writeFileSync(script,"require('node:child_process').spawn("+JSON.stringify(binary)+",process.argv.slice(2),{stdio:'inherit'})");
            writeFileSync(path.join(home,'resume'),"const fs=require('node:fs');fs.writeFileSync('客户端',String(process.pid));"+
              "const timer=setInterval(()=>{if(fs.existsSync('可退出'))clearInterval(timer)},10);setTimeout(()=>process.exit(9),15000).unref()");
            args=[script,'resume',sessionId,'--remote',route.address,'--cd',home];
          }

          exit=gatedWindow(command,args,home,process.env,home,lease!.id,async(foreground,windows_job)=>{
            await broker.dispatch('open.claim',{...target(),foreground,windows_job,window_mode:windowMode('codex',command,[],opaque)});
            entry=foreground;await gate.hold();
          });
          await Promise.race([gate.reached,exit.then(()=>assert.fail('入口未登记即退出'))]);
          claimed=held()!;
          assert.deepEqual(claimed.window?.entry,entry);
          if(opaque&&!grouped){

            const saved={...claimed.window!,mode:'opaque' as const,job:undefined};
            store.setSetting('takeover:'+id,{...claimed,window:saved});
          }
          break;
        }
        case'staleProof':
          assert.equal(held()?.window?.remoteExit,undefined);
          await leases.watchRemote(id,randomUUID(),new AbortController().signal,()=>false);
          assert.equal(held()?.window?.remoteExit,undefined);break;
        case'remoteProof':{
          gate.resume();
          const end=performance.now()+7500;
          while(!held()?.window?.remoteExit){
            assert.ok(performance.now()<end,'不借助定期巡检也应捕获同组客户端');await delay(10);
          }
          const proof=held()!.window!.remoteExit!;
          assert.equal(proof.length,1);assert.notEqual(proof[0]!.pid,entry!.pid);
          while(!existsSync(ready)){assert.ok(performance.now()<end);await delay(10);}
          assert.equal(proof[0]!.pid,Number(readFileSync(ready,'utf8')));
          assert.equal(held()?.verifiedNative,undefined);assert.deepEqual(held()?.window?.natives,[]);
          writeFileSync(done,'');assert.equal(await exit,0);break;
        }
        case'staleGroup':
          assert.deepEqual(await report({lease_id:randomUUID(),foreground_ended:true}),{returned:false});break;
        case'groupExited':
          if(!state.settled){assert.equal(await check(),false);break;}
          assert.deepEqual(await report({window_report:{controller,entry,outcome:'waited'}}),{returned:true});break;
        case'register':
          assert.equal(await leases.registration(registration('codex',sessionId,{cwd:home,endpoint:{
            mode:'embedded',address:'其他窗口',epoch:randomUUID(),configHome:home,...legacy,
          }})),undefined);
          assert.equal(held()?.verifiedNative,undefined);break;
        case'backendDead':backend='dead';assert.equal(await check(),false);break;
        case'ended':assert.deepEqual(await report({foreground_ended:true}),{returned:false});break;
        case'notStartedReport':assert.deepEqual(await report({foreground_outcome:'not_started'}),{returned:false});break;
        case'wrongNoSpawn':
          assert.deepEqual(await noSpawn({...controller,procStart:'另一代'}),{returned:false});break;
        case'not_started':

          control=state.origin==='legacy'?'unknown':'dead';
          assert.equal(await check(),state.settled);break;
        case'noSpawn':control='alive';assert.deepEqual(await noSpawn(controller),{returned:true});break;
        case'revoke':store.updatePeer(id,{enabled:false});break;
        case'unknown':client='unknown';assert.equal(await check(),false);break;
        case'restart':await restart();assert.equal(await check(),false);break;
        case'exited':
          if(exit){
            gate.resume();assert.equal(await exit,0);client=undefined;
          }else client='dead';
          if(!state.settled)assert.equal(await check(),false);
          else{
            const end=Date.now()+7000;
            while(!await check()){assert.ok(Date.now()<end,'原入口退出后未取得容器凭据');await delay(40);}
          }
          break;
        case'reboot':{
          if(state.boot){

            const old=held()!,scope=old.window!.scope!;
            assert.ok(scope);
            const before=scope.domain==='windows'?{...scope,uptime:scope.uptime!+3600}:{...scope,bootId:randomUUID()};
            store.setSetting('takeover:'+id,{...old,window:{...old.window,scope:before}});
          }else{

            const old=held()!;
            if(old.window?.localBroker)store.setSetting('takeover:'+id,{...old,window:{...old.window,localBroker:randomUUID()}});
          }
          await restart();assert.equal(await check(),state.settled);
          break;
        }
        case'successor':
          control=client='dead';
          t.mock.timers.enable({apis:['Date'],now:Date.now()});
          assert.equal(await check(),false);t.mock.timers.tick(300000);assert.equal(await check(),false);
          token=leases.wait(id)?.token;assert.ok(token);
          successor=randomUUID();
          store.saveEndpoint({...route,runtimeId:successor,native:{...native,procStart:'接替代次'}});
          assert.equal(leases.wait(id)?.token,undefined);
          uncertain();
          assert.equal(lifecycle(broker).ownedCodexRoute(id),undefined);break;
        case'asserted':
          assert.equal(leases.wait(id)?.token,undefined);
          await assert.rejects(leases.confirmClosed(id,token!,()=>assert.fail('旧令牌不得进入授权')),
            {code:'takeover_confirmation_unavailable'});break;
        case'patrol':assert.equal(await check(),state.settled);break;
        case'recover':
          if(held()){
            await assert.rejects(leases.codexSubscriptionGuard(peer(),route),{code:'takeover_unverified'});
            await assert.rejects(lifecycle(broker).prepare(peer()),{code:'foreground_active'});
          }
          await lifecycle(broker).schedulePairedRecovery(id,true);
          assert.equal(codex.created.length>0||codex.ensured>0,state.recovered);
          break;
        default:assert.fail('尚未回放的远程租约事件 '+where);
      }
      const current=held();
      assert.equal(current?.id,state.settled?undefined:lease?.id,where);
      if(state.phase==='claimed')assert.ok(current?.foreground,where);
      if(!state.boot)assert.equal(current?.window?.scope,undefined,where);
      if(state.opaque&&current?.window?.entry)assert.equal(current.window.mode,'opaque',where);
      const runtime=state.record==='successor'?successor:route.runtimeId;
      assert.equal(store.endpoint(id)?.runtimeId,state.backendClosed?undefined:runtime,where);
      assert.equal(store.bindings.current(id),undefined,where);
      assert.equal(store.endpoints(id).some(ep=>ep.mode==='embedded'&&!ep.active),state.foregroundClosed,where);
      const delivery=store.rooms.delivery(copy)!;
      assert.equal(delivery.state,!successor&&frames.some(f=>f.event==='successor')?'accepted':'unknown',where);
      const past=store.setting<Record<string,unknown>>('roomPastDelivery:'+copy.messageId)?.[copy.membershipId];
      assert.deepEqual(past,state.backendClosed?[delivery.attempts,route.epoch,delivery.updatedAt]:undefined,where);
      const returns=store.events().filter(row=>row.type==='takeover.returned').map(row=>row.data);
      assert.deepEqual(returns,state.settled?[{peerId:id,leaseId:lease!.id,backend:state.backendDead?'dead':'unknown'}]:[],where);
      assert.equal(store.setting('takeoverAsserted:'+id),undefined,where);
      assert.equal(peer().owner,'nxbridge',where);
    }
    for(const host of adapters){
      assert.equal(host.runtimeReleased,false);assert.deepEqual(host.released,[]);assert.deepEqual(host.woken,[]);
      assert.equal(host.ensured,0);assert.deepEqual(host.created,[]);
    }
  });
}
