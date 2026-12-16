import path from 'node:path';
import {realpathSync} from 'node:fs';
import {isClaudeNpmEntry,isRenamedWindowsHostImage,isStandaloneClaudeImage} from './host-entry.js';
import type {ProcessIdentity} from './process.js';


export function claudeNpmEntry(args:readonly string[]):string|undefined{
  const entry=args[args[1]==='--'?2:1];
  if(!entry||!path.isAbsolute(entry))return;
  try{
    const resolved=realpathSync.native(entry);
    if(isClaudeNpmEntry(resolved))return resolved;
  }catch{                        }
}

export function claudeNodeImage(image:string|undefined):boolean{
  return process.platform!=='win32'&&!!image&&/^node(?:js)?$/.test(path.basename(image));
}

export function claudeBinaryImage(image:string):boolean{
  return /^claude(?:\.exe)?$/i.test(path.basename(image))||
    (process.platform==='win32'?isRenamedWindowsHostImage(image,'claude'):isStandaloneClaudeImage(image));
}


export async function claudeProcessEntry(identity:ProcessIdentity,argsFor:(identity:ProcessIdentity)=>Promise<string[]>):Promise<string|undefined>{
  const {image}=identity;
  if(!image||!path.isAbsolute(image))return;
  if(claudeNodeImage(image))return claudeNpmEntry(await argsFor(identity));
  if(claudeBinaryImage(image))return image;
}
