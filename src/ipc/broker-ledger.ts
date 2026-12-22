import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {BridgeError} from '../shared/errors.js';

const lockKey=(device:bigint,inode:bigint)=>{
  const major=(device>>8n&0xfffn)|(device>>32n&0xfffff000n);
  const minor=(device&0xffn)|(device>>12n&0xffffff00n);
  return major.toString(16)+':'+minor.toString(16)+':'+inode;
};


export function linuxDbLockHolders(table:string,keys:Set<string>):number[]{
  const pids=new Set<number>();
  for(const line of table.split('\n')){
    const match=/^\d+:\s+(?:POSIX|OFDLCK)\s+ADVISORY\s+(?:READ|WRITE)\s+(-?\d+)\s+([\da-f]+):([\da-f]+):(\d+)\s/i.exec(line);
    if(!match)continue;
    const pid=Number(match[1]);
    const resource=match[2]!.toLowerCase().replace(/^0+(?=.)/,'')+':'+match[3]!.toLowerCase().replace(/^0+(?=.)/,'')+':'+match[4];
    if(keys.has(resource)){
      if(!Number.isSafeInteger(pid)||pid<=0)throw new BridgeError('broker_resource_unverified','账本内核锁没有可核验的进程身份。');
      pids.add(pid);
    }
  }
  return [...pids];
}

export function brokerLedgerFiles(home:string){
  return ['nxbridge.db','nxbridge.db-shm','nxbridge.db-wal','nxbridge.db-journal'].flatMap(name=>{
    const file=path.join(home,name),stat=lstatSync(file,{bigint:true,throwIfNoEntry:false});
    if(!stat)return [];
    if(!stat.isFile())throw new BridgeError('broker_resource_unverified','账本资源不是普通文件，无法核验占用进程。');
    return[{file:realpathSync.native(file),key:lockKey(stat.dev,stat.ino)}];
  });
}

export function linuxLedgerLockHolders(home:string):number[]{
  const files=brokerLedgerFiles(home);
  return files.length?linuxDbLockHolders(readFileSync('/proc/locks','utf8'),new Set(files.map(row=>row.key))):[];
}
