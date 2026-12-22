import {execFile} from 'node:child_process';
import {lstatSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {assertNativeSnapshot,assertNativeSupervisorRegistration,nativeOwnershipRecords,rememberNativeProcesses,saveNativeOwnership,validNativeHandle,type NativeOwnership} from '../../process/owned-native.js';
import {currentLinuxBootId,ownedProcesses,ownedRecordMatchesGeneration,recordOwnedProcess} from '../../process/owned-processes.js';
import {generationFormat,matchesProcess,processAncestors,processArguments,type ProcessIdentity} from '../../process/process.js';
import {claudeNodeImage,claudeNpmEntry} from '../../process/claude-entry.js';
import {isStandaloneClaudeImage} from '../host-image.js';
import {readJson,sameDirectory} from '../../shared/files.js';
import {BridgeError} from '../../shared/errors.js';
import {checkPrivateSocketDirectory,persistentSocketLocation} from '../../shared/local-paths.js';
import {remainingTime} from '../../shared/time-budget.js';
import type {RegisterInput} from '../../types.js';
import type {SessionRecord} from './claude-inbox.js';
import {claudeRegistration} from './identity.js';


let darwinBoot:Promise<string|undefined>|undefined;
async function bootSession():Promise<string|undefined>{
  if(process.platform==='linux')return currentLinuxBootId();
  if(process.platform!=='darwin')return;
  darwinBoot??=promisify(execFile)('/usr/sbin/sysctl',['-n','kern.bootsessionuuid'],{encoding:'utf8',timeout:1500})
    .then(({stdout})=>stdout.trim().toLowerCase(),()=>undefined);
  return darwinBoot;
}
export async function creationInbox(address:string|undefined){
  if(!address)return;
  const boot=await bootSession();
  if(boot&&/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(boot))return{address,boot};
}
function privateAddress(home:string,address:string):boolean{
  const name=path.basename(address),directory=persistentSocketLocation(home,name);
  return /^ci-[a-f0-9]{16}\.sock$/.test(name)&&path.join(directory,name)===address&&checkPrivateSocketDirectory(directory);
}
export function requireUnusedInbox(home:string,address:string):void{
  if(!privateAddress(home,address)||lstatSync(address,{throwIfNoEntry:false}))
    throw new BridgeError('socket_directory_conflict','Claude 收件地址已被占用或目录不再私有，未启动。');
}

export interface CreationClaim {sessionId:string;pid:number;startedAt:string;address:string}
interface Entry {id:string;sessionId:string;pid?:number;kind?:string;status?:string;waitingFor?:string;state?:string}
type Inventory=(deadline:number)=>Promise<{agents:Entry[];supervisor:ProcessIdentity}|undefined>;


export function inventoryState({status,waitingFor,state}:Pick<Entry,'state'|'status'|'waitingFor'>):RegisterInput['state']{
  if(waitingFor||status==='waiting')return 'needsHuman';
  if(status==='busy')return 'busy';
  if(status==='idle')return 'ready';
  return state==='blocked'?'needsHuman':state==='working'?'busy':'unknown';
}
const localEvidence={
  boot:bootSession,chain:processAncestors,args:processArguments,assertSupervisor:assertNativeSupervisorRegistration,record:recordOwnedProcess,
  socket(home:string,address:string){
    if(!privateAddress(home,address))return;
    const file=lstatSync(address,{bigint:true,throwIfNoEntry:false});
    if(file?.isSocket()&&Number(file.uid)===process.getuid?.()&&file.nlink===1n)return file.dev+'/'+file.ino;
  },
  session(configHome:string,pid:number){
    const file=path.join(configHome,'sessions',pid+'.json'),stat=lstatSync(file);
    if(!stat.isFile()||stat.uid!==process.getuid?.())throw new BridgeError('claude_session_unverified','原生会话登记不是当前用户的普通文件。');
    return readJson<SessionRecord>(file);
  }
};


export async function corroborateCreation(intent:NativeOwnership,guard:(claim?:CreationClaim)=>void,
  inventory:Inventory,source=localEvidence):Promise<RegisterInput|undefined>{
  const {home,peerId,submission,configHome,executable}=intent,inbox=submission?.inbox;
  if(intent.phase!=='intent'||intent.releasedToUser||intent.handle||intent.sessionId||intent.native||
    !submission?.reservation||submission.stage!=='submitted'||!executable||!inbox||!inbox.boot)return;
  const {address,boot}=inbox,deadline=performance.now()+12_000;
  const current=(claim?:CreationClaim,expected=intent)=>{
    remainingTime(deadline,Infinity);guard(claim);assertNativeSnapshot(home,peerId,expected);
  };
  const scan=async()=>{
    const socket=source.socket(home,address);
    if(!socket)return;
    const list=await inventory(deadline);
    if(!list)return;
    const {agents,supervisor}=list;

    let found:{agent:Entry;pid:number;record:SessionRecord}|undefined;
    for(const agent of agents){
      const {pid}=agent;
      if(pid==null)continue;
      if(!Number.isSafeInteger(pid)||pid<=0)return;
      let record:SessionRecord;
      try{record=source.session(configHome,pid);}
      catch(error){
        if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;

        const [identity]=await source.chain(pid,1,remainingTime(deadline,2000));
        if(!identity||identity.pid===pid&&['Z','X'].includes(identity.state??''))continue;
        return;
      }
      if(record.messagingSocketPath!==address)continue;
      if(found||agent.kind!=='background'||!agent.sessionId||!validNativeHandle(agent.id)||
        ['failed','completed','exited','stopped','done'].includes(agent.state??'')||
        record.pid!==pid||record.sessionId!==agent.sessionId||record.kind!=='bg'||record.unwatched!==true||
        !record.cwd||!sameDirectory(record.cwd,submission.cwd))return;
      found={agent,pid,record};
    }
    if(!found)return;
    const {pid,record,agent}=found;
    if(agents.some(row=>row!==agent&&(row.sessionId===agent.sessionId||row.id===agent.id||row.pid===pid)))return;
    const [native,pty,manager]=await source.chain(pid,3,remainingTime(deadline,5000));
    if(!native||!pty||!manager||native.pid!==pid||!matchesProcess(record,native)||
      native.parentPid!==pty.pid||pty.parentPid!==manager.pid||manager.pid!==supervisor.pid||
      manager.startedAt!==supervisor.startedAt||!manager.image||manager.image!==supervisor.image||
      [native,pty,manager].some(row=>!row.startedAt||!row.image||!sameDirectory(row.image,manager.image!)||['Z','X'].includes(row.state??'')))return;
    const node=claudeNodeImage(manager.image);
    if(!node&&(!sameDirectory(manager.image,executable)||
      [native,pty,manager].some(row=>!/^claude$/i.test(row.name)&&!isStandaloneClaudeImage(row.image!))))return;
    const args=(row:ProcessIdentity)=>source.args(row,remainingTime(deadline,2000));
    const ptyArgs=await args(pty);
    if(!ptyArgs.includes('--bg-pty-host'))return;
    let nativeScript:string|undefined;
    if(node){

      nativeScript=claudeNpmEntry(ptyArgs);
      if(!nativeScript||!sameDirectory(nativeScript,executable)||claudeNpmEntry(await args(native))!==nativeScript||
        claudeNpmEntry(await args(manager))!==nativeScript)return;
    }
    const identity=({pid,startedAt}:ProcessIdentity)=>({pid,startedAt});
    const claim={sessionId:agent.sessionId,pid,startedAt:native.startedAt,address};
    const binding:NativeOwnership={...intent,phase:'bound',handle:agent.id,sessionId:agent.sessionId,
      native:{...identity(native),generationFormat},nativeImage:native.image,...(nativeScript?{nativeScript}:{}),supervisor:identity(supervisor)};
    return {binding,claim,supervisor,pty,native,agent,socket,record};
  };
  current();
  if(await source.boot()!==boot||intent.bootId&&intent.bootId!==boot)return;
  current();
  const first=await scan();
  if(!first)return;
  current(first.claim);
  const last=await scan();
  if(!last||first.socket!==last.socket||first.pty.pid!==last.pty.pid||first.pty.startedAt!==last.pty.startedAt||
    JSON.stringify(first.binding)!==JSON.stringify(last.binding))return;
  const {claim,binding,native,pty,supervisor,agent}=last;
  const owners=ownedProcesses(home);
  if(owners.notes.length||owners.records.some(item=>item.peerId===peerId||item.proof.launchId===intent.id||
    ownedRecordMatchesGeneration(item,native)||ownedRecordMatchesGeneration(item,pty)))return;
  let unreadable=false;
  const conflict=nativeOwnershipRecords(home,()=>{unreadable=true;}).some(row=>row.peerId!==peerId&&
    (row.id===intent.id||row.sessionId===claim.sessionId||row.submission?.inbox?.address===address||
      row.handle===binding.handle&&sameDirectory(row.configHome,configHome)));
  if(unreadable||conflict)return;

  const checkedSession=()=>{
    source.assertSupervisor(configHome,supervisor);
    const final=source.session(configHome,claim.pid);
    if(final.pid===claim.pid&&final.sessionId===claim.sessionId&&matchesProcess(final,native)&&final.kind==='bg'&&
      final.unwatched===true&&final.cwd===last.record.cwd&&final.messagingSocketPath===address&&source.socket(home,address)===last.socket)return final;
  };
  if(!checkedSession())return;
  current(claim);

  saveNativeOwnership(binding);
  await rememberNativeProcesses(binding,native,pty,()=>{remainingTime(deadline,Infinity);guard(claim);},source.record);
  const final=checkedSession();
  if(!final)return;
  const registration=claudeRegistration({record:final,pid:claim.pid},address,undefined,{configHome,configHomeExplicit:intent.configHomeExplicit});
  current(claim,binding);
  return{...registration,state:inventoryState(agent)};
}
