import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {uptime} from 'node:os';
import {promisify} from 'node:util';
import {currentCreationBoot} from './creation-boot.js';

export interface WindowScope {
  domain:'windows'|'linux'|'wsl2'|'darwin';
  machine:string;
  distro?:string;
  bootId?:string;
  uptime?:number;
}
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const machine=/^[a-f0-9]{64}$/;
const run=promisify(execFile);
let cached:WindowScope|undefined;
let preparing:Promise<void>|undefined;

async function readScope():Promise<WindowScope|undefined>{
  if(process.platform==='darwin'){
    const options={timeout:2500,encoding:'utf8' as const};
    const [board,boot]=await Promise.all([
      run('/usr/sbin/ioreg',['-rd1','-c','IOPlatformExpertDevice'],options),
      run('/usr/sbin/sysctl',['-n','kern.bootsessionuuid'],options),
    ]);
    const id=/"IOPlatformUUID"\s*=\s*"([a-f0-9-]+)"/i.exec(board.stdout)?.[1],bootId=boot.stdout.trim().toLowerCase();
    if(id&&uuid.test(id)&&uuid.test(bootId))return{domain:'darwin',machine:createHash('sha256').update(id.toLowerCase()).digest('hex'),bootId};
    return;
  }
  const value=await currentCreationBoot();
  if(value?.domain==='wsl2')return{...value,distro:process.env.WSL_DISTRO_NAME};
  return value;
}


export async function prepareWindowScope():Promise<void>{
  if(cached)return;
  preparing??=readScope().then(scope=>{cached=scope;},()=>{}).finally(()=>{preparing=undefined;});
  await preparing;
}
export function currentWindowScope():WindowScope|undefined{
  if(cached)return cached.domain==='windows'?{...cached,uptime:uptime()}:{...cached};
}


export function compareWindowScope(before:WindowScope|undefined,current:WindowScope|undefined):'same'|'reboot'|'distro'|'cross-machine'|'unknown'{
  if(!before||!current||!machine.test(before.machine)||!machine.test(current.machine))return'unknown';
  if(before.domain!==current.domain)return'cross-machine';
  if(before.domain==='wsl2'){
    if(!before.distro||!current.distro)return'unknown';

    if(before.distro!==current.distro)return'distro';
  }
  if(before.machine!==current.machine)return'cross-machine';
  if(before.domain==='windows'){
    const {uptime:a}=before,{uptime:b}=current;
    if(a===undefined||b===undefined||!Number.isFinite(a)||!Number.isFinite(b)||a<0||b<0)return'unknown';
    return b<a?'reboot':'same';
  }
  if(!before.bootId||!current.bootId||!uuid.test(before.bootId)||!uuid.test(current.bootId))return'unknown';
  return before.bootId.toLowerCase()===current.bootId.toLowerCase()?'same':'reboot';
}
