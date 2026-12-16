import {readFileSync,realpathSync,statSync} from 'node:fs';
import path from 'node:path';
import type {Host} from '../../types.js';

const header='@echo off\ngoto start\n:find_dp0\nset dp0=%~dp0\nexit /b\n:start\nsetlocal\ncall :find_dp0\n';
const nodeProgram='if exist "%dp0%\\node.exe" (\nset "_prog=%dp0%\\node.exe"\n) else (\nset "_prog=node"\nset pathext=%pathext:;.js;=;%\n)\n'+
  'endlocal & goto #_undefined_# 2>nul || title %comspec% & "%_prog%" ';


function forwardsTo(source:string,target:string){
  const cmd=source.toLowerCase().split(/\r?\n/).map(line=>line.trim().replace(/[ \t]+/g,' ')).filter(Boolean).join('\n');
  const js=target.endsWith('.js');
  if(cmd===header+(js?nodeProgram:'')+'"%dp0%\\'+target+'" %*')return true;
  const direct='"%~dp0\\'+target+'" %*';
  if(!js)return cmd===direct||cmd==='@'+direct;
  return cmd==='@if exist "%~dp0\\node.exe" (\n"%~dp0\\node.exe" '+direct+'\n) else (\n@setlocal\n@set pathext=%pathext:;.js;=;%\nnode '+direct+'\n)';
}


export function windowsNpmEntry(host:Host,shim:string):string|undefined{
  if(host==='agy'||path.basename(shim).toLowerCase()!==host+'.cmd')return;
  const dir=path.dirname(shim),local=path.basename(dir)==='.bin'&&path.basename(path.dirname(dir))==='node_modules';
  const name=host==='claude'?'@anthropic-ai/claude-code':'@openai/codex';
  const relative=path.win32.join(local?'..':'node_modules',name);
  const root=path.join(local?path.dirname(dir):path.join(dir,'node_modules'),name);
  try{
    const info=statSync(shim);
    if(!info.isFile()||info.size>8192)return;
    const manifest=JSON.parse(readFileSync(path.join(root,'package.json'),'utf8'));
    const declared=typeof manifest.bin==='string'?manifest.bin:manifest.bin?.[host];
    if(manifest.name!==name||typeof declared!=='string')return;
    const bin=declared.replaceAll('\\','/').replace(/^\.\//,'');
    if(host==='claude'?bin!=='cli.js'&&bin!=='bin/claude.exe':bin!=='bin/codex.js')return;
    if(!forwardsTo(readFileSync(shim,'utf8'),path.win32.join(relative,bin)))return;
    const file=path.join(root,bin);
    if(realpathSync.native(file)===path.join(realpathSync.native(root),bin))return file;
  }catch{                                 }
}
