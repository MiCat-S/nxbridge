import {createRequire} from 'node:module';
import path from 'node:path';
import {resolveCli} from '../process/host-command.js';


export function nativeCodexBinary(configured?:string):string{
  const cli=resolveCli('codex',configured);
  if(!cli.prefix.length)return cli.command;
  const windows=process.platform==='win32',arch=process.arch==='arm64'?'aarch64':'x86_64';
  const triple=arch+(windows?'-pc-windows-msvc':process.platform==='darwin'?'-apple-darwin':'-unknown-linux-musl');
  const manifest=createRequire(cli.prefix[0]!).resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`);
  return path.join(path.dirname(manifest),'vendor',triple,'bin',windows?'codex.exe':'codex');
}
