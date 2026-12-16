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
