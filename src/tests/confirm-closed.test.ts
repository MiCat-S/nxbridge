import assert from 'node:assert/strict';
import test from 'node:test';
import {guardCommandArgs} from '../app/command-args.js';
import {confirmClosedCommand,confirmClosedText} from '../app/commands/open-command.js';
import {dispatchCommand} from '../app/dispatch.js';
import {HELP_TEXT} from '../app/help.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';

const member='m1',token='13eb8cc5-24b8-45d0-8326-e356feaaa95f';
const args=['--member',member,'--lease',token],terminal={pid:77,procStart:'generation',tty:true};
const origin=async()=>terminal;

test('确认关窗要求显式成员和本次令牌，帮助与错误参数不会触发提交',async()=>{
  for(const help of [HELP_TEXT,guardCommandArgs('confirm-closed',['-h']).help!,guardCommandArgs('confirm-closed',['--help']).help!]){
    assert.match(help,/nxbridge confirm-closed --member <成员 ID> --lease <令牌>/);
    assert.match(help,/独立终端.*只确认这一次.*AI 不会/);
    assert.match(help,/只有确认窗口已经关掉时再运行/);
    assert.match(help,/连续观察 2 分钟.*核实会话身份.*没有活跃窗口或未决操作/);
    assert.match(help,/已离房.*只解除.*不会自动加入.*被拒绝.*Ctrl\+C.*核对会继续/);
  }
  for(const invalid of [[],args.slice(0,2),args.slice(2),[...args,'--force'],['--pair',member,'--lease',token],
      ['--member',member,'--member','m2'],['--member','  ','--lease',token],['--member',member,'--lease','--force']])
    await assert.rejects(dispatchCommand('confirm-closed',invalid),{code:'invalid_arguments'});
});

test('确认回执指明同一个窗口和后续核验，新旧服务都不声称已恢复',async()=>{
  const window='你 09:08 打开的 小青 窗口（在 WSL Ubuntu）';
  const call=async<T>()=>({confirmed:true,window}) as T;
  const result=await confirmClosedCommand(args,{origin,call});
  const text=confirmClosedText(result);
  assert.ok(text.includes(window));assert.match(text,/连续观察 2 分钟.*核实会话身份.*没有活跃窗口或未决操作/);
  const legacy=confirmClosedText({confirmed:true});
  assert.match(legacy,/已记录.*自动核对/);
  assert.doesNotMatch(text+legacy,/已恢复|已经退出|13eb8cc5/);
});

test('只把显式目标、令牌与终端来源随一次写入交给协调器',async()=>{
  let count=0;
  const call=async<T>(method:string,params:unknown,options?:{mutation?:boolean})=>{
    count++;assert.equal(method,'open.confirm-closed');assert.equal(options?.mutation,true);
    assert.deepEqual(params,{peer_id:member,lease_token:token,terminal_origin:terminal});
    return{confirmed:true} as T;
  };
  for(const value of [undefined,{...terminal,tty:false}])
    await assert.rejects(confirmClosedCommand(args,{origin:async()=>value,call}),{code:'user_terminal_required'});
  assert.equal(count,0);
  for(const input of [args,['--lease',token,'--member',member]])
    assert.deepEqual(await confirmClosedCommand(input,{origin,call}),{confirmed:true});
  assert.equal(count,2);
});

test('保留协调器给出的失败原因和终端位置，未知结果不重发',async()=>{
  for(const [error,message] of [
    [new BridgeError('takeover_confirmation_unavailable','只能在 WSL Ubuntu 确认。'),/^只能在 WSL Ubuntu 确认。.*指定的系统.*独立终端/],
    [new BridgeError('user_terminal_required','未核验终端来源。'),/^未核验终端来源。.*独立交互终端/],
    [new BridgeError('unknown_method','不支持的操作'),/尚不支持确认关窗.*已无提示就不用再确认/],
    [new DeliveryError('timeout','等待超时。',true),/可能已记录.*请勿重复/],
  ] as const){
    let count=0;
    await assert.rejects(confirmClosedCommand(args,{origin,call:async()=>{count++;throw error;}}),
      {message,code:error.code==='unknown_method'?'takeover_confirmation_unavailable':error.code});
    assert.equal(count,1);
  }
});

const receipt='本次核对的回执',name='小青';
const detached=(notify:boolean)=>({confirmed:true,detached:{name,notify,receipt}});

test('离房核对交给原请求者时立即返回，不轮询也不承诺自动加入',async()=>{
  const methods:string[]=[];
  const result=await confirmClosedCommand(args,{origin,call:async<T>(method:string)=>{
    methods.push(method);return detached(true) as T;
  },wait:async()=>assert.fail('已约定向原请求者送达')});
  assert.deepEqual(methods,['open.confirm-closed']);
  assert.deepEqual(result.detached,{name,notify:true,status:'observing'});
  const text=confirmClosedText(result);
  assert.match(text,/已记录.*2 分钟.*同一请求.*收到核对结果.*重试.*新写入.*停止/);
  assert.doesNotMatch(text+JSON.stringify(result),/自动加入|自动恢复|自动重试|13eb8cc5|本次核对的回执/);
});

for(const outcome of ['ready','active','unavailable','disconnected','timeout'] as const){
  test('离房终端只读本次回执，确认不重发 '+outcome,async t=>{
    let now=0;
    t.mock.method(performance,'now',()=>now);
    const calls:{method:string;params:unknown;options?:{mutation?:boolean;start?:boolean}}[]=[],lines:string[]=[];
    const result=await confirmClosedCommand(args,{origin,write:text=>lines.push(text),wait:async ms=>{now+=ms;},
      call:async<T>(method:string,params:unknown,options?:{mutation?:boolean;start?:boolean})=>{
        calls.push({method,params,options});
        if(method==='open.confirm-closed')return detached(false) as T;
        if(outcome==='disconnected'||outcome==='ready'&&now===30_000)throw new DeliveryError('disconnected','连接中断',true);
        return {status:outcome==='timeout'||now<120_000?'observing':outcome} as T;
      }});
    assert.equal(calls[0]?.method,'open.confirm-closed');
    assert.equal(calls[0]?.options?.mutation,true);
    assert.ok(calls.length>1);
    for(const {method,params,options} of calls.slice(1)){
      assert.equal(method,'open.confirmation-status');
      assert.deepEqual(params,{peer_id:member,receipt});
      assert.equal(options?.start,false);
      assert.equal(options?.mutation,false);
    }
    assert.equal(result.detached?.status,outcome==='disconnected'?'timeout':outcome);
    assert.equal(now,outcome==='timeout'||outcome==='disconnected'?180_000:120_000);
    assert.match(lines[0]!,/确认已记录.*Ctrl\+C/);
    assert.deepEqual(lines.slice(1,4).map(line=>line.match(/(\d+) 秒/)?.[1]),['30','60','90']);
    const text=confirmClosedText(result);
    if(outcome==='ready')assert.match(text,/核对通过.*小青.*请再运行一次.*加入、配对或切换会话命令/);
    else if(outcome==='active')assert.match(text,/又有活动.*仍不能加入.*关掉.*重试.*新提示/);
    else if(outcome==='timeout'||outcome==='disconnected')assert.match(text,/等待已超时.*继续核对.*再运行一次/);
    else assert.match(text,/确认已失效.*请再运行一次.*按新的提示操作/);
    assert.doesNotMatch(text+lines.join('')+JSON.stringify(result),/自动恢复|自动加入|AI|13eb8cc5|本次核对的回执/);
  });
}

test('按 Ctrl+C 只退出本地等待，释放监听器并保留已记录的确认',async()=>{
  const before=process.listeners('SIGINT'),methods:string[]=[];
  const result=await confirmClosedCommand(args,{origin,call:async<T>(method:string)=>{
    methods.push(method);return detached(false) as T;
  },write:()=>{
    const stop=process.listeners('SIGINT').find(listener=>!before.includes(listener));
    assert.ok(stop);
    queueMicrotask(()=>stop('SIGINT'));
  }});
  assert.deepEqual(methods,['open.confirm-closed']);
  assert.deepEqual(process.listeners('SIGINT'),before);
  assert.equal(result.detached?.status,'interrupted');
  assert.match(confirmClosedText(result),/确认已记录.*退出等待.*继续核对.*刚才被拒绝的.*命令/);
});
