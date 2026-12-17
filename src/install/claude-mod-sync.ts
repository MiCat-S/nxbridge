import {lstatSync,mkdirSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {readJson,sameDirectory} from '../shared/files.js';
import {atomicWriteFile} from '../storage/atomic-file.js';
import {VERSION} from '../version.js';
import {cacheBelongsTo,inside,matchesManagedMarker,ownsMarketplace} from './installation.js';
import {pendingBrokerRuntime,pluginFileHashes,type InstallReceipt} from './runtime-install.js';
import {withSetupRecoveryLock} from './setup-journal.js';

export type ClaudeModSyncResult=
  |{status:'synced';generation:string;verify?:()=>boolean}
  |{status:'busy'|'locked'|'unavailable'};

interface Installation {
  version:number;
  disabled?:boolean;
  pendingSetup?:unknown;
  claudeInstalled:boolean;
  marketplace:string;
  hostHomes?:{claude?:string};
  cacheDirectories?:{host:string;directory:string}[];
  cacheInventory?:{host:string;directory:string}[];
}


export function claudeModInstallationGeneration(home:string):string|undefined{
  try{
    const stat=lstatSync(path.join(home,'install-manifest.json'),{bigint:true});
    if(stat.isFile())return [stat.dev,stat.ino,stat.mtimeNs].join(':');
  }catch{             }
}

const locked=(code?:string)=>code==='EBUSY'||code==='ETXTBSY'||process.platform==='win32'&&(code==='EPERM'||code==='EACCES');
const cacheHome=(directory:string)=>path.resolve(directory,'../../../../..');



export async function syncClaudeModCache(home:string,buildId:string|undefined,configHome:string,check:()=>void):Promise<ClaudeModSyncResult>{
  const unavailable={status:'unavailable'} as const,busy={status:'busy'} as const;
  if(!buildId)return unavailable;
  const stateFile=path.join(home,'setup-state.json'),pendingFile=path.join(home,'setup-pending.json');
  const pending=()=>!!lstatSync(pendingFile,{throwIfNoEntry:false});
  const sync=async():Promise<ClaudeModSyncResult>=>{

    check();
    try{
      if(pending())return busy;
      const state=readJson<Installation>(stateFile);
      if(state.pendingSetup)return busy;
      const market=path.join(home,'marketplace'),source=path.join(market,'plugins','claude');
      const generation=claudeModInstallationGeneration(home);
      if(state.version!==1||state.disabled||!state.claudeInstalled||!generation||
        !pendingBrokerRuntime(home,buildId)||!sameDirectory(state.marketplace,market)||!ownsMarketplace(market,home)||
        !inside(realpathSync.native(home),realpathSync.native(source))||
        state.hostHomes?.claude&&!sameDirectory(state.hostHomes.claude,configHome))return unavailable;
      const receipt=readJson<InstallReceipt>(path.join(home,'install-manifest.json'));
      if(receipt.buildId!==buildId||!matchesManagedMarker(receipt.owner,home))return unavailable;
      const root=receipt.roots.find(row=>sameDirectory(row.directory,market)),prefix='plugins/claude/';
      if(!root)return unavailable;
      const expected=Object.fromEntries(Object.entries(root.files).filter(([name])=>name.startsWith(prefix))
        .map(([name,hash])=>[name.slice(prefix.length),hash]));
      const contents=new Map<string,Buffer>();
      if(!isDeepStrictEqual(expected,pluginFileHashes(source,'claude',contents))||
        readJson<{version:string}>(path.join(source,'.claude-plugin','plugin.json')).version!==VERSION||
        !sameDirectory(readJson<{home:string}>(path.join(source,'runtime.json')).home,home))return unavailable;
      const targets=state.cacheInventory?.filter(row=>row.host==='claude'&&sameDirectory(cacheHome(row.directory),configHome));
      if(!targets?.length)return unavailable;
      const writes:{file:string;bytes:Buffer}[]=[];
      for(const {directory} of targets){
        const parent=path.join(configHome,'plugins','cache','nxbridge-local','nxbridge');
        if(!sameDirectory(path.dirname(directory),parent)||!inside(realpathSync.native(configHome),realpathSync.native(directory))||
          !state.cacheDirectories?.some(row=>row.host==='claude'&&sameDirectory(row.directory,directory))||
          !receipt.roots.some(row=>sameDirectory(row.directory,directory)&&isDeepStrictEqual(row.files,expected)))return unavailable;
        const actual=pluginFileHashes(directory,'claude');
        if(!cacheBelongsTo(directory,'claude',home)||Object.keys(actual).some(file=>!Object.hasOwn(expected,file)))return unavailable;
        for(const [file,bytes] of contents)if(actual[file]!==expected[file])writes.push({file:path.join(directory,file),bytes});
      }
      const current=()=>{
        const latest=readJson<Installation>(stateFile);
        return !latest.disabled&&latest.claudeInstalled&&!latest.pendingSetup&&!pending()&&
          generation===claudeModInstallationGeneration(home)&&!!pendingBrokerRuntime(home,buildId);
      };

      if(writes.length){
        if(!current())return busy;
        for(const {file,bytes} of writes){
          mkdirSync(path.dirname(file),{recursive:true});
          atomicWriteFile(file,bytes);
        }
      }
      return{status:'synced',generation,verify:()=>{
        try{return current()&&targets.every(({directory})=>cacheBelongsTo(directory,'claude',home)&&
          isDeepStrictEqual(pluginFileHashes(directory,'claude'),expected));}
        catch{return false;}
      }};
    }catch(error){
      const code=(error as NodeJS.ErrnoException).code;
      if(locked(code))return{status:'locked'};
      if(!code||code==='runtime_path'||/^E[A-Z]+$/.test(code))return unavailable;
      throw error;
    }
  };
  try{
    return await withSetupRecoveryLock(home,sync);
  }catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    if(code==='setup_in_progress'||code==='setup_recovery_lock')return busy;
    throw error;
  }
}
