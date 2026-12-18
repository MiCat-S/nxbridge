import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,renameSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {PartnerProfileCoordination} from '../broker/profiles/coordination.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {CodexNativeRpc} from '../hosts/codex/codex-native-rpc.js';
import type {CodexOwnedRoutes} from '../hosts/codex/codex-owned-routes.js';
import type {CodexTierCheckpoint} from '../hosts/host-contract.js';
import {saveManagedRuntime,type ManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {Store} from '../storage/store.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

async function lostAck(t:TestContext,hidePath:boolean){
  const temp=temporaryDirectory(),home=temp.directory,db=path.join(home,'nxbridge.db');
  let store=new Store(db),codex=new CodexAdapter(DEFAULT_CONFIG,home);
  t.after(async()=>{codex.close();store.close();await temp.cleanup();});
  const issuer=store.register(registration('claude','issuer')),sessionId=randomUUID(),runtimeId=randomUUID();
  const {id}=store.register(registration('codex',sessionId,{cwd:home,endpoint:{
    mode:'app-server',address:'test://profile',epoch:'first',runtimeId,pid:process.pid,procStart:'fixture'}}));
  const peer=()=>store.peer(id),endpoint=store.endpoint(id)!;
  store.updatePeer(id,{owner:'nxbridge',state:'ready',model:'chosen',effort:'high',serviceTier:null});
  store.rooms.create([issuer.id,id]);
  const runtime:ManagedRuntime={id:runtimeId,kind:'owned',owner:managedMarker(home),peerId:id,sessionId,
    state:'ready',endpoint:endpoint.address,pid:endpoint.pid!,procStart:endpoint.procStart!,createdAt:1};
  saveManagedRuntime(home,runtime);


  const file=path.join(home,'tier.jsonl');
  const line=JSON.stringify({type:'event_msg',payload:{type:'thread_settings_applied',thread_id:sessionId,
    thread_settings:{model:'chosen',reasoning_effort:'high',service_tier:'priority',permission_profile:{type:'disabled'},
      approval_policy:'never',approvals_reviewer:'user'}}})+'\n';
  const initial=JSON.stringify({type:'session_meta',payload:{id:sessionId}})+'\n'+line+
    JSON.stringify({type:'response_item',payload:{type:'message',role:'assistant',content:['旧正文']}})+'\n';
  writeFileSync(file,initial,'utf8');

  let writes=0;
  const connect=()=>{
    const rpc=new CodexNativeRpc(request=>{
      if(request.method==='thread/settings/update'){
        writes++;rpc.disconnected('设置已发出，回执前断连');return;
      }
      const thread={id:sessionId,path:hidePath&&!writes?undefined:file,status:{type:'idle'},model:'chosen',reasoningEffort:'high'};
      rpc.receive({id:request.id,result:{thread}});
    },()=>{},endpoint.address);
    const owner=codex as unknown as {installPool(address:string,rpc:CodexNativeRpc,runtime:ManagedRuntime):void;ownedRoutes:CodexOwnedRoutes};
    owner.installPool(endpoint.address,rpc,runtime);
    owner.ownedRoutes.subscribed({peer:peer(),endpoint},rpc);
    const unexpected=()=>assert.fail('不应访问其他宿主');
    const unused={modelProfile:unexpected,setProfile:unexpected,readProfile:unexpected};
    return new PartnerProfileCoordination({store,home,config:DEFAULT_CONFIG,adapters:{codex,agy:unused,claude:unused}},{
      lifecycle:()=>({enabled:true,stopped:false,restarting:false,retiring:false,preparing:false,takingOver:false}),
      permissionHeld:()=>false,beginChange:()=>()=>{},pump:async()=>{},
    });
  };

  const replace=()=>{
    codex.close();store.close();
    store=new Store(db);codex=new CodexAdapter(DEFAULT_CONFIG,home);
    return {service:connect(),codex};
  };
  const service=connect(),set=codex.setProfile.bind(codex);
  const submitted:(CodexTierCheckpoint|null)[]=[];
  codex.setProfile=(target,route,value,guard,options)=>set(target,route,value,guard,{...options,beforeSubmit:checkpoint=>{
    submitted.push(checkpoint?structuredClone(checkpoint):null);options?.beforeSubmit?.(checkpoint);
  }});
  await service.command(peer(),'set',{serviceTier:'fast'},issuer);
  assert.equal(service.profiles.intent(peer())?.status,'unknown');
  assert.equal(submitted.length,1);
  const [checkpoint]=submitted;
  if(hidePath)assert.equal(checkpoint,null);
  else assert.equal(checkpoint?.position.offset,Buffer.byteLength(initial));
  const legacy=()=>{
    const intent=service.profiles.intent(peer())!;
    delete intent.tierCheckpoint;delete intent.attemptId;
    store.setSetting('partnerProfile:'+id,intent);
  };
  const reconnect=()=>{
    store.deactivate(id);endpoint.epoch='second';store.saveEndpoint(endpoint);
  };
  return {id,peer,checkpoint,replace,legacy,reconnect,writes:()=>writes,publish:()=>appendFileSync(file,line,'utf8'),
    rotate:()=>{renameSync(file,file+'.old');writeFileSync(file,initial+line,'utf8');}};
}

test('旧版提交无档位边界，核实模型后再次换代也不能采纳旧档位',async t=>{
  const f=await lostAck(t,false);
  f.legacy();
  const first=f.replace();
  await first.service.synchronize(f.id);
  assert.equal(first.service.profiles.intent(f.peer())?.status,'applied');
  assert.equal(f.peer().serviceTier,null);
  f.reconnect();
  const next=f.replace(),read=t.mock.method(next.codex,'readProfile');
  await next.service.synchronize(f.id);
  assert.deepEqual(read.mock.calls.map(call=>call.arguments[3]),[null]);
  assert.equal(f.peer().serviceTier,null);assert.equal(f.writes(),1);
});

for(const history of ['原文件追加','同路径换文件','写前没有路径'] as const)
test('Codex 回执丢失后原端点交接，回读和补读共用本次写前位置，'+history,async t=>{
  const f=await lostAck(t,history==='写前没有路径');
  if(history==='同路径换文件')f.rotate();
  const recovery=f.replace(),read=t.mock.method(recovery.codex,'readProfile');
  await recovery.service.synchronize(f.id);
  assert.deepEqual(read.mock.calls.map(call=>call.arguments[3]),[f.checkpoint]);
  assert.equal(recovery.service.profiles.intent(f.peer())?.status,'applied');
  assert.equal(f.peer().serviceTier,null);

  const {service,codex}=f.replace(),query=t.mock.method(codex,'publishedTier');
  await service.synchronize(f.id);
  assert.equal(f.peer().serviceTier,null);
  f.publish();
  await service.command(f.peer(),'get',{});
  assert.deepEqual(query.mock.calls.map(call=>[call.arguments[2],call.arguments[3]?.checkpoint]),
    [[false,f.checkpoint],[true,f.checkpoint]]);
  const expected=history==='原文件追加'?'fast':null;
  assert.equal(f.peer().serviceTier,expected);
  assert.equal(service.profiles.intent(f.peer())?.tier?.saved,expected??undefined);
  assert.equal(f.writes(),1);
});
