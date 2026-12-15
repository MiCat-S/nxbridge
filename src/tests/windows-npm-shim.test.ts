import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {resolveConfiguredCommand} from '../process/host-command.js';
import {windowsNpmEntry} from '../process/windows/npm-shim.js';
import {temporary} from './support/temporary.js';

const header=['@ECHO off','GOTO start',':find_dp0','SET dp0=%~dp0','EXIT /b',':start','SETLOCAL','CALL :find_dp0',''];
const node=['IF EXIST "%dp0%\\node.exe" (','  SET "_prog=%dp0%\\node.exe"',') ELSE (','  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;% ',')','','endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  '].join('\r\n');

test('Windows npm 命令仅转为同一包声明并且脚本原样转发的宿主入口',t=>{
  for(const [host,name,bin,local] of [['claude','@anthropic-ai/claude-code','cli.js',false],
    ['claude','@anthropic-ai/claude-code','bin/claude.exe',false],['codex','@openai/codex','bin/codex.js',true]] as const){
    const root=temporary(t),modules=path.join(root,'node_modules'),dir=local?path.join(modules,'.bin'):root;
    const shim=path.join(dir,host+'.cmd'),pkg=path.join(modules,name),entry=path.join(pkg,bin),manifest=path.join(pkg,'package.json');
    mkdirSync(dir,{recursive:true});mkdirSync(path.dirname(entry),{recursive:true});
    const script=bin.endsWith('.js');
    const target=path.win32.join(local?'..':'node_modules',name,bin);
    const source=[...header,(script?node:'')+'"%dp0%\\'+target+'" %*',''].join('\r\n');
    writeFileSync(shim,source);writeFileSync(manifest,JSON.stringify({name,bin:{[host]:'./'+bin}}));
    assert.equal(windowsNpmEntry(host,shim),undefined);
    writeFileSync(entry,'测试文件，不运行');
    assert.equal(windowsNpmEntry(host,shim),entry);
    if(process.platform==='win32'){
      const args=['参数 含空格','&','%PATH%'],expected=script?{command:process.execPath,prefix:[entry,...args]}:{command:entry,prefix:args};
      assert.deepEqual(resolveConfiguredCommand(host,[shim,...args],{}),expected);
      assert.deepEqual(resolveConfiguredCommand(host,[path.basename(shim),...args],{PATH:dir}),expected);
    }
    for(const altered of [source.replace('%*','--其他参数 %*'),source+'echo 另有逻辑',source.replace(target,'其他文件.js')]){
      writeFileSync(shim,altered);
      assert.equal(windowsNpmEntry(host,shim),undefined);
      assert.throws(()=>resolveConfiguredCommand(host,[shim],{}),{code:'cli_shim'});
    }
    writeFileSync(shim,source);writeFileSync(manifest,JSON.stringify({name:'其他包',bin:{[host]:bin}}));
    assert.equal(windowsNpmEntry(host,shim),undefined);
  }
});

test('Windows 普通文本、未知包装脚本均不能充当后台程序',{skip:process.platform!=='win32'},t=>{
  const home=temporary(t),text=path.join(home,'入口.txt');
  writeFileSync(text,'仅供检查');
  for(const host of ['claude','codex','agy'] as const){
    assert.throws(()=>resolveConfiguredCommand(host,[text],{},'binary'),{code:'launch_command_invalid'});
    assert.throws(()=>resolveConfiguredCommand(host,[path.basename(text)],{PATH:home},'binary'),{code:'launch_command_invalid'});
    assert.throws(()=>resolveConfiguredCommand(host,[path.join(home,host+'.cmd')],{}),{code:'cli_shim'});
  }
});
