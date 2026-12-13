import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporary } from './support/temporary.js';

const cli=path.join(path.dirname(fileURLToPath(import.meta.url)),'..','cli.js');
const run=(home:string,...args:string[])=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',env:{...process.env,NXBRIDGE_HOME:home},timeout:30000});

test('拼错的命令输出说明到 stderr 并以失败退出',t=>{
  const result=run(temporary(t),'stauts');
  assert.equal(result.status,1);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,/命令：setup\/update/);
  assert.equal(JSON.parse(result.stderr.trim().split('\n').at(-1)!).code,'unknown_command');
});

test('帮助列出全部面向用户的命令并成功退出',t=>{
  const result=run(temporary(t),'help');
  assert.equal(result.status,0);
  for(const command of ['on/off claude|codex|agy','config list','reload','retire --member','doctor [--current]','partner-profile'])assert.ok(result.stdout.includes(command),command);
  assert.doesNotMatch(result.stdout,/--partner/);
});

test('后台成员设置沿用 partner-profile，并校验宿主专属参数',t=>{
  const home=temporary(t);
  const help=run(home,'partner-profile','--help');
  assert.equal(help.status,0);assert.match(help.stdout,/nxbridge partner-profile codex\|claude\|agy/);
  const invalid=run(home,'partner-profile','gemini','--service-tier','fast');
  assert.equal(invalid.status,1);assert.match(invalid.stderr,/--service-tier 仅用于 Codex/);
});
