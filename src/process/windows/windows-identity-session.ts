import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {preparedWindowsHelper,windowsHookIdentityHelper,withWindowsIdentityHome} from './windows-hook-identity.js';
import type {ProcessAncestry,ProcessIdentity} from '../process.js';
import {BridgeError} from '../../shared/errors.js';
import {lineSplitter} from '../../shared/line-splitter.js';

export interface WindowsHostIdentity {pid:number;parentPid:number;image:string;launchImage:string;procStart:string;procStartTicks:string;commandLine:string}
export interface WindowsGeneration {pid:number;generation?:string;ticks?:string;localTicks?:string;missing?:boolean}
export type WindowsIdentityMode='codex'|'claude'|'codex-hook'|'claude-hook'|'process';
type Query=WindowsIdentityMode|'probe'|'ancestors'|'job-state';
type JobIdentity=Pick<ProcessIdentity,'pid'|'startedAt'>;
interface Pending {
  mode:Query;
  deadline:number;
  timer:NodeJS.Timeout;
  accept:(value:unknown)=>boolean;
  reject:(error:unknown)=>void;
}
const pidValid=(pid:number)=>Number.isSafeInteger(pid)&&pid>0&&pid<=0xffffffff;
const generationValid=(value:unknown)=>typeof value==='string'&&/^\d{1,20}$/.test(value);
const invalid=()=>new BridgeError('process_identity_invalid','Windows 身份查询参数无效。');
const unavailable=(message:string)=>new BridgeError('hook_identity_unavailable',message);
const isBulk=(mode:Query)=>mode==='probe'||mode==='ancestors';
const silenceMs=5000,idleMs=120000,maxAgeMs=1800000,maxRequests=4096;


export class WindowsIdentityTimeout extends BridgeError {
  constructor(message='身份查询助手超时，本次身份未确认。'){super('process_identity_unknown',message);}
}


export async function withWindowsIdentitySession<T>(home:string,work:()=>Promise<T>):Promise<T>{
  if(process.platform!=='win32')return work();
  const session=new WindowsIdentitySession(home);
  try{return await withWindowsIdentityHome(home,work,session);}
  finally{session.close();}
}


export class WindowsIdentitySession {
  private child?:ChildProcessWithoutNullStreams;
  private opening?:Promise<ChildProcessWithoutNullStreams>;
  private waiting=0;
  private failures=0;
  private retryAt=0;
  private singleShotAt=0;
  private startedAt=0;
  private sent=0;
  private idle?:NodeJS.Timeout;
  private silence?:NodeJS.Timeout;
  private sequence=0;
  private progressAt=0;
  private pending=new Map<number,Pending>();
  private expired=new Map<number,number>();
  private bulk=new Set<number>();
  private queued=new Map<number,string>();
  private closed=false;

  constructor(private home:string,private launch=(binary:string)=>spawn(binary,['serve'],{detached:false,windowsHide:true,stdio:['pipe','pipe','pipe']})){}
  private retire():void{
    clearTimeout(this.idle);this.idle=undefined;
    clearTimeout(this.silence);this.silence=undefined;
    const child=this.child;this.child=undefined;
    this.expired.clear();this.bulk.clear();this.queued.clear();
    child?.kill();
  }
  private noteFailure():void{

    this.failures=Math.min(6,this.failures+1);
    if(this.failures<3)return;
    this.retryAt=performance.now()+Math.min(30000,5000*2**(this.failures-3));
  }
  private fail(error:unknown,child=this.child):void{
    if(child!==this.child)return;
    if(child&&!this.closed)this.noteFailure();
    this.retire();
    for(const request of this.pending.values()){clearTimeout(request.timer);request.reject(error);}
    this.pending.clear();
  }
  private drained():void{
    if(this.pending.size)return;
    clearTimeout(this.silence);
    if(this.expired.size){

      const oldest=this.expired.values().next().value!;
      const remaining=Math.min(this.progressAt+silenceMs,oldest+2*silenceMs)-performance.now();
      if(remaining<=0)this.fail(new WindowsIdentityTimeout());
      else this.silence=setTimeout(()=>this.drained(),Math.ceil(remaining)).unref();
      return;
    }

    if(this.sent>=maxRequests||performance.now()-this.startedAt>=maxAgeMs)this.retire();
    else this.idle?.refresh();
  }
  private open():Promise<ChildProcessWithoutNullStreams>{
    if(this.closed)return Promise.reject(unavailable('身份查询助手已关闭。'));
    if(this.child)return Promise.resolve(this.child);
    if(performance.now()<this.retryAt)return Promise.reject(unavailable('身份查询助手连续重启，请稍后重试。'));

    return this.opening??=windowsHookIdentityHelper(this.home).then(binary=>this.start(binary),error=>{
      if(!this.child&&!this.closed)this.noteFailure();
      throw error;
    }).finally(()=>{this.opening=undefined;});
  }

  takeSingleShot():boolean{
    if(this.child||this.closed)return false;
    const now=performance.now();
    if(now>=this.retryAt||now<this.singleShotAt)return false;
    this.singleShotAt=Math.max(this.retryAt,now+5000);return true;
  }
  private start(binary:string):ChildProcessWithoutNullStreams{
    if(this.closed)throw unavailable('身份查询助手已关闭。');
    if(this.child)return this.child;
    const now=performance.now();
    if(now<this.retryAt)throw unavailable('身份查询助手连续重启，请稍后重试。');
    let child:ChildProcessWithoutNullStreams;
    try{child=this.launch(binary);}
    catch{this.noteFailure();throw unavailable('身份查询助手无法启动。');}
    this.child=child;this.startedAt=now;this.sent=0;

    this.idle=setTimeout(()=>{if(this.child===child&&!this.pending.size)this.retire();},idleMs).unref();
    child.stdout.setEncoding('utf8');child.stderr.resume();
    const disconnected=()=>this.fail(unavailable('身份查询管道已关闭。'),child);
    child.stdin.on('error',disconnected);child.stdout.on('error',disconnected);child.stderr.on('error',disconnected);
    child.once('error',()=>this.fail(unavailable('身份查询助手无法启动。'),child));
    child.once('exit',()=>this.fail(unavailable('身份查询助手已退出。'),child));
    child.stdout.once('end',disconnected);

    child.stdout.on('data',lineSplitter(()=>this.bulk.size?16*1024*1024:1024*1024,{
      line:line=>{
        if(this.child!==child)return;
        try{
          const reply=JSON.parse(line);
          if(!Number.isSafeInteger(reply.id))throw Error();
          if(this.queued.has(reply.id))throw Error();
          const request=this.pending.get(reply.id),bulk=this.bulk.delete(reply.id);
          if(!request&&!this.expired.delete(reply.id))return;
          if(!bulk&&this.bulk.size&&Buffer.byteLength(line)>1024*1024)throw Error();

          this.progressAt=performance.now();
          if(request){
            if(this.progressAt>=request.deadline)request.reject(new WindowsIdentityTimeout());
            else if(reply.error!=null){
              if(typeof reply.error!=='string'||!reply.error||reply.result!=null)throw Error();
              request.reject(request.mode==='process'&&reply.error==='native exact process missing'
                ?new BridgeError('process_missing','会话进程已经结束。')
                :new BridgeError('process_identity_unknown',reply.error));
            }else if(!request.accept(reply.result))throw Error();
            clearTimeout(request.timer);this.pending.delete(reply.id);
          }
          if(this.progressAt-this.startedAt>=silenceMs)this.failures=0;
          if(bulk)this.flushBulk(child);
          this.drained();
        }catch{this.fail(unavailable('身份查询响应格式错误。'),child);}
      },
      overflow:()=>this.fail(unavailable('身份查询响应超过限制。'),child),
      stopped:()=>this.child!==child,
    }));
    return child;
  }
  read(pid:number,timeout=2000,skipOrigin=false,host:'codex'|'claude'='codex'):Promise<WindowsHostIdentity>{
    return this.identify(pid,skipOrigin?(host==='claude'?'claude-hook':'codex-hook'):host,timeout);
  }
  readClaudeEnd(pid:number,timeout:number):Promise<WindowsHostIdentity>{
    return this.identify(pid,'claude-hook',timeout,true);
  }
  async identify(pid:number,mode:WindowsIdentityMode,timeout:number,preparedOnly=false):Promise<WindowsHostIdentity>{
    if(!pidValid(pid))throw invalid();
    return this.request<WindowsHostIdentity>(mode,[String(pid)],timeout,value=>
      pidValid(value.pid)&&(mode!=='process'||value.pid===pid)&&Number.isSafeInteger(value.parentPid)&&value.parentPid>=0&&
      typeof value.image==='string'&&typeof value.launchImage==='string'&&generationValid(value.procStart)&&
      generationValid(value.procStartTicks)&&typeof value.commandLine==='string',preparedOnly);
  }
  async ancestors(pid:number,depth:number,timeout:number):Promise<ProcessAncestry>{
    if(!pidValid(pid)||!Number.isSafeInteger(depth)||depth<1)throw invalid();
    return this.request<ProcessAncestry>('ancestors',[String(pid),String(depth)],timeout,value=>
      typeof value.complete==='boolean'&&typeof value.reason==='string'&&Array.isArray(value.ancestors)&&
      value.ancestors.length<=depth&&(!value.complete||value.ancestors.length>0||value.reason==='missing')&&
      value.ancestors.every((row,index,rows)=>row.pid===(index?rows[index-1]!.parentPid:pid)&&
        Number.isSafeInteger(row.parentPid)&&row.parentPid>=0&&typeof row.name==='string'&&generationValid(row.startedAt)));
  }
  async probe(pids:number[],timeout:number):Promise<WindowsGeneration[]>{
    const deadline=performance.now()+timeout;
    if(pids.length>32768||!pids.every(pidValid))throw invalid();
    const requested=new Set(pids),count=pids.length,args=pids.map(String);
    return this.request<WindowsGeneration[]>('probe',args,deadline-performance.now(),rows=>
      Array.isArray(rows)&&rows.length<=count&&rows.every(row=>requested.has(row.pid)&&
        (row.missing===true?row.generation===undefined:row.missing===undefined&&generationValid(row.generation))));
  }
  async jobState(job:string,root:JobIdentity,holder:JobIdentity,timeout:number):Promise<'alive'|'dead'>{
    if(!job||job.includes('\0')||![root,holder].every(row=>pidValid(row.pid)&&generationValid(row.startedAt)))throw invalid();

    const args=[Buffer.from(job).toString('base64'),String(root.pid),root.startedAt,String(holder.pid),holder.startedAt];
    return this.request<'alive'|'dead'>('job-state',args,timeout,state=>state==='alive'||state==='dead');
  }
  private startPrepared():ChildProcessWithoutNullStreams{
    const binary=preparedWindowsHelper(this.home);
    if(!binary)throw unavailable('Claude 会话结束时，原生身份查询助手尚未就绪。');
    return this.start(binary);
  }

  async prepare(timeout=10000):Promise<void>{await this.identify(process.pid,'process',timeout);}
  private async waitForOpen(deadline:number):Promise<ChildProcessWithoutNullStreams>{
    let timer:NodeJS.Timeout|undefined;
    this.waiting++;
    try{
      const left=Math.floor(deadline-performance.now());
      if(left<=0)throw new WindowsIdentityTimeout();
      return await Promise.race([new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(new WindowsIdentityTimeout('等待身份查询助手启动超时，本次身份未确认。')),left);
      }),this.open()]);
    }catch(error){
      if(error instanceof BridgeError&&error.code==='timeout')throw new WindowsIdentityTimeout(error.message);
      throw error;
    }finally{clearTimeout(timer);this.waiting--;}
  }
  private async request<T>(mode:Query,args:string[],timeout:number,valid:(value:T)=>boolean,preparedOnly=false):Promise<T>{
    const deadline=performance.now()+timeout;
    try{return await this.enqueue(mode,args,deadline,valid,preparedOnly);}
    catch(error){

      if(error instanceof BridgeError){
        if(isBulk(mode)&&['hook_identity_unavailable','process_identity_unknown'].includes(error.code))
          throw new BridgeError('process_census_incomplete',error.message);
        if(mode!=='codex-hook'&&mode!=='claude-hook'&&error.code==='hook_identity_unavailable')
          throw new BridgeError('process_identity_unknown',error.message);
      }
      throw error;
    }
  }
  private async enqueue<T>(mode:Query,args:string[],deadline:number,valid:(value:T)=>boolean,preparedOnly:boolean):Promise<T>{
    if(deadline<=performance.now())throw new WindowsIdentityTimeout();
    const bulk=isBulk(mode);

    if(this.pending.size+this.waiting+this.expired.size>=(bulk?254:256))throw unavailable('身份查询队列已满，请稍后重试。');
    const id=++this.sequence,line=[id,mode,...args].join(' ');
    if(line.length>65536)throw invalid();
    const child=this.child??(preparedOnly?this.startPrepared():await this.waitForOpen(deadline));
    const budget=Math.floor(deadline-performance.now());
    if(budget<=0)throw new WindowsIdentityTimeout();
    if(child!==this.child)throw unavailable('身份查询助手已退出。');
    return new Promise<T>((resolve,reject)=>{
      const timer=setTimeout(()=>{
        this.pending.delete(id);
        const error=new WindowsIdentityTimeout();reject(error);
        if(this.queued.delete(id)){this.drained();return;}
        this.expired.set(id,performance.now());
        if(performance.now()-this.progressAt>=silenceMs)this.fail(error,child);
        else this.drained();
      },budget);
      const accept=(value:unknown)=>{
        if(!valid(value as T))return false;
        resolve(value as T);return true;
      };
      if(!this.pending.size&&!this.expired.size)this.progressAt=performance.now();
      this.pending.set(id,{accept,reject,timer,mode,deadline});
      if(bulk&&this.bulk.size>=2)this.queued.set(id,line);
      else this.send(child,id,line,bulk);
    });
  }
  private send(child:ChildProcessWithoutNullStreams,id:number,line:string,bulk:boolean):void{
    if(bulk)this.bulk.add(id);
    this.sent++;
    try{child.stdin.write(line+'\n');}
    catch{this.fail(unavailable('身份查询管道写入失败。'),child);}
  }

  private flushBulk(child:ChildProcessWithoutNullStreams):void{
    for(const [id,line] of this.queued){
      this.queued.delete(id);
      const request=this.pending.get(id)!;
      if(performance.now()>=request.deadline){
        this.pending.delete(id);clearTimeout(request.timer);request.reject(new WindowsIdentityTimeout());
        continue;
      }
      this.send(child,id,line,true);
      break;
    }
  }
  close():void{this.closed=true;this.fail(unavailable('身份查询助手已关闭。'));}
}
