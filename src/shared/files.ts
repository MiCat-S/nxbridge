import {readFileSync,realpathSync,statSync} from 'node:fs';
import path from 'node:path';
import {atomicWriteText,atomicWriteFileAsync,type AtomicWriteOptions} from '../storage/atomic-file.js';
export function readJson<T>(filename: string): T {
  return JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/, '')) as T;
}

export function atomicJson(filename: string, value: unknown, options:AtomicWriteOptions={}): void {
  atomicWriteText(filename,jsonText(value),options);
}

const jsonText=(value:unknown)=>JSON.stringify(value,null,2)+'\n';
export function atomicJsonAsync(filename:string,value:unknown,options:AtomicWriteOptions={}):Promise<void>{
  return atomicWriteFileAsync(filename,jsonText(value),options);
}

export function directoryKey(value:string):string {
  let resolved=path.resolve(value);
  try{resolved=realpathSync.native(resolved);}catch{}
  return process.platform==='win32'?resolved.toLowerCase():resolved;
}

export function sameDirectory(a: string, b: string): boolean {
  return a === b || directoryKey(a) === directoryKey(b);
}


export function directoryAvailable(directory:string):boolean{
  try{return statSync(directory,{throwIfNoEntry:false})?.isDirectory()??false;}catch{return false;}
}
