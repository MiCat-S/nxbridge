import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {brokerLedgerFiles,linuxLedgerLockHolders} from '../ipc/broker-ledger.js';
import {psEnvironment} from '../process/posix/posix-process.js';
import {readWindowsFileOwners} from '../process/windows/windows-hook-identity.js';
import {BridgeError} from '../shared/errors.js';
import {remainingTime} from '../shared/time-budget.js';

export {linuxDbLockHolders} from '../ipc/broker-ledger.js';
export type BrokerResourceHolder={pid:number;startedAt?:string};
const execute=promisify(execFile);


export async function brokerResourceHolders(home:string,deadline:number):Promise<BrokerResourceHolder[]>{
  if(process.platform==='linux')return linuxLedgerLockHolders(home).map(pid=>({pid}));
  const files=brokerLedgerFiles(home);
  if(!files.length)return [];
  if(process.platform==='win32'){
    const found=new Map<string,BrokerResourceHolder>();
    for(const {file} of files)for(const row of await readWindowsFileOwners(file,deadline)){
      if(!Number.isSafeInteger(row.pid)||row.pid<=0||!/^\d+$/.test(row.startedAt))
        throw new BridgeError('broker_resource_unverified','Windows 未返回完整的账本占用代次。');
      found.set(row.pid+':'+row.startedAt,row);
    }
    return [...found.values()];
  }
  if(process.platform==='darwin'){
    let stdout:string;
    try{({stdout}=await execute('/usr/sbin/lsof',['-nP','-F0p','--',...files.map(row=>row.file)],{
      env:psEnvironment('darwin'),timeout:remainingTime(deadline,6000),maxBuffer:1024*1024
    }));}
    catch(error){
      const failure=error as {code?:number;stderr?:string;stdout?:string;killed?:boolean};
      if(failure.code!==1||failure.stderr?.trim()||failure.killed)throw new BridgeError('broker_resource_unverified','无法核验 macOS 的账本占用快照。');
      stdout=failure.stdout??'';
    }
    return [...new Set(stdout.split('\0').flatMap(field=>{
      const match=/^\s*p([1-9]\d*)$/.exec(field);
      const pid=Number(match?.[1]);
      return Number.isSafeInteger(pid)&&pid>0?[pid]:[];
    }))].map(pid=>({pid}));
  }
  throw new BridgeError('broker_resource_unverified','当前系统无法查询账本资源的内核持有者。');
}
