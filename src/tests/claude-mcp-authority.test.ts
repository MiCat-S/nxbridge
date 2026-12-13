import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {ClaudeMcpAuthority,claudeFallbackRpcName,claudeFallbackTool} from '../hosts/claude/mcp-authority.js';
import {hookClient} from '../integration/hooks/hook-client.js';
import {hook} from '../integration/hooks/hook-control.js';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import {temporary} from './support/temporary.js';

const origin={sessionId:'root',pid:10,procStart:'generation'};
const call={tool_use_id:'native-call',tool_name:'mcp__plugin_nxbridge_bridge__read_messages',tool_input:{message_ids:['one']}};

test('Claude 备用服务仅注册 bridge，PreToolUse 和凭证守卫覆盖新旧名称',()=>{
  const plugin=(file:string)=>JSON.parse(readFileSync(new URL('../../plugins/claude/'+file,import.meta.url),'utf8'));
  assert.deepEqual(Object.keys(plugin('.mcp.json').mcpServers),['bridge']);
  const matcher=new RegExp(plugin('hooks/hooks.json').hooks.PreToolUse[0].matcher);
  const authority=new ClaudeMcpAuthority();
  for(const server of ['plugin_nxbridge_bridge','plugin_nxbridge_codex','bridge','codex']){
    for(const tool of ['partner_profile','recover_partner','choose_partner','read_messages']){
      const tool_name='mcp__'+server+'__'+tool;
      assert.match(tool_name,matcher);
      assert.equal(claudeFallbackTool(tool_name),tool);
      assert.equal(claudeFallbackRpcName(tool_name),'mcp__'+server.replace(/bridge$/,'codex')+'__'+tool);
      assert.equal(authority.issue(origin,{...call,tool_name,agent_id:'child'}),false);
    }
  }
  for(const tool of ['mcp__nxbridge__partner_profile','mcp__plugin_other_bridge__read_messages']){
    assert.doesNotMatch(tool,matcher);
    assert.equal(claudeFallbackTool(tool),undefined);
    assert.equal(claudeFallbackRpcName(tool),tool);
  }
});

test('Claude 新前缀经薄 hook 和本地授权都能让旧协调器校验同一份调用证据',async t=>{
  const home=temporary(t),before=process.env.NXBRIDGE_HOME;
  process.env.NXBRIDGE_HOME=home;
  t.after(()=>{if(before===undefined)delete process.env.NXBRIDGE_HOME;else process.env.NXBRIDGE_HOME=before;});
  await ensureHome(home);
  const authority=new ClaudeMcpAuthority(),received:unknown[]=[];
  const server=await listenBroker(home,async(method,params:any)=>{
    assert.equal(method,'hook.client.claude');
    received.push(params.input);
    return{output:{allowed:authority.issue(origin,params.input)}};
  });
  t.after(()=>server.close());
  const input={...call,hook_event_name:'PreToolUse',session_id:origin.sessionId};
  const subagent={...input,tool_name:'mcp__plugin_nxbridge_bridge__partner_profile',agent_id:'child'};
  assert.deepEqual(await hookClient('claude',subagent,()=>{},async()=>assert.fail('薄 hook 未送达')),{allowed:false});
  assert.deepEqual(received,[{...subagent,tool_name:'mcp__plugin_nxbridge_codex__partner_profile'}]);
  const identity={pid:origin.pid,record:{sessionId:origin.sessionId,cwd:home},
    native:{pid:origin.pid,startedAt:origin.procStart,parentPid:1,name:'claude'}};
  const local=(request:unknown)=>hook('claude',request,()=>{},{home,claude:{identity,configHome:home},
    call:async<T>(method:string,params:any)=>{
      assert.equal(method,'claude.mcp.authorize');
      assert.deepEqual(params.input,{...call,tool_name:'mcp__plugin_nxbridge_codex__read_messages'});
      return{authorized:authority.issue(params.origin,params.input)} as T;
    }});
  assert.equal((await local(subagent) as any).hookSpecificOutput.permissionDecision,'deny');
  assert.deepEqual(await local(input),{});
  authority.consume(origin,call.tool_use_id,'read_messages',call.tool_input);
});

test('原生主会话凭证按调用、进程代次和参数只消费一次',()=>{
  const authority=new ClaudeMcpAuthority();
  assert.equal(authority.issue(origin,call,100),true);
  authority.consume(origin,call.tool_use_id,'read_messages',{message_ids:['one']},200);
  assert.throws(()=>authority.consume(origin,call.tool_use_id,'read_messages',call.tool_input,201),{code:'root_tool_unverified'});
  for(const [scope,tool,input,now]of [
    [{...origin,pid:11},'read_messages',call.tool_input,200],
    [{...origin,procStart:'new'},'read_messages',call.tool_input,200],
    [{...origin,sessionId:'child'},'read_messages',call.tool_input,200],
    [origin,'receive_messages',call.tool_input,200],
    [origin,'read_messages',{message_ids:['other']},200],
    [origin,'read_messages',call.tool_input,60100],
  ] as const){
    authority.issue(origin,call,100);
    assert.throws(()=>authority.consume(scope,call.tool_use_id,tool,input,now),{code:'root_tool_unverified'});
  }
});

test('共享主会话编号的原生子代理无法取得历史读取凭证，其他工具不被加上审批改写',()=>{
  const authority=new ClaudeMcpAuthority();
  assert.equal(authority.issue(origin,{...call,agent_id:'child'},100),false);
  assert.throws(()=>authority.consume(origin,call.tool_use_id,'read_messages',call.tool_input,101),{code:'root_tool_unverified'});
  assert.equal(authority.issue(origin,{...call,agent_transcript_path:'child.jsonl'},100),false);
  assert.equal(authority.issue(origin,{tool_name:'mcp__plugin_nxbridge_codex__send_message'},100),true);
  assert.equal(authority.issue(origin,{tool_name:call.tool_name},100),false);
  assert.equal(claudeFallbackTool('Read'),undefined);
});
