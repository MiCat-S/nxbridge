import path from 'node:path';
import {WindowsIdentityTimeout} from '../../process/windows/windows-identity-session.js';
import {BridgeError,DeliveryError,RuntimeRecoveryHold} from '../../shared/errors.js';
import {QUIET_MS} from '../../shared/status-visibility.js';
import {delay} from '../../shared/time.js';
import {isEmbeddedWake,type Host} from '../../types.js';
import {hookControlPrompt} from '../../integration/hooks/hook-output.js';

interface HookScope {host:Host;sessionId:string;configHome:string}
function scopeKey(scope:HookScope):string{
  const home=path.resolve(scope.configHome);
  return JSON.stringify([scope.host,scope.sessionId,process.platform==='win32'?home.toLowerCase():home]);
}


export class HookIdentityChecks {
  private failures=new Map<string,{since:number;last:number}>();
  get hasFailures(){

    for(const [key,record] of this.failures){
      if(Date.now()-record.last<QUIET_MS)return true;
      this.failures.delete(key);
    }
    return false;
  }

  async verify<T>(scope:HookScope,deadline:number,connected:(()=>boolean)|undefined,read:(timeout:number)=>Promise<T>):Promise<T|undefined>{
    const key=scopeKey(scope);
    for(let attempt=0;attempt<2;attempt++){

      const timeout=Math.min(2000,Math.floor(deadline-performance.now()-150));
      if(connected?.()===false)return;
      if(timeout<=0)break;
      try{
        const identity=await read(timeout);
        if(connected?.()===false||performance.now()>=deadline)return;
        this.failures.delete(key);
        return identity;
      }catch(error){
        const missing=scope.host==='claude'&&error instanceof BridgeError&&error.code==='claude_identity_missing';
        if(!missing&&!(error instanceof WindowsIdentityTimeout))throw error;
        if(attempt||deadline-performance.now()<=250)break;
        await delay(100);
      }
    }
    const now=Date.now(),previous=this.failures.get(key);
    this.failures.delete(key);
    this.failures.set(key,{since:previous&&now-previous.last<QUIET_MS?previous.since:now,last:now});
    if(this.failures.size>256)this.failures.delete(this.failures.keys().next().value!);
  }

  recent(scope:HookScope):boolean{
    const record=this.failures.get(scopeKey(scope));
    return !!record&&Date.now()-record.last<QUIET_MS;
  }
  issue(scope:HookScope,peerId:string){
    const key=scopeKey(scope),record=this.failures.get(key);
    if(!record)return;
    if(Date.now()-record.last>=QUIET_MS){this.failures.delete(key);return;}
    if(record.last-record.since<QUIET_MS)return;
    return{peerId,host:scope.host,code:'hook_identity_delayed',since:record.since,
      human_message:'暂时确认不了这个窗口的进程身份，发给它的消息可能会晚到。nxbridge 会自动重试，不用操作。',
      model_message:'window process identity still unverified; delivery may be delayed; nxbridge retries automatically'};
  }
}


export function hookRecoveryHeld(error:unknown):boolean{
  if(!(error instanceof DeliveryError)||error.uncertain)return false;
  const {phase,operation}=error as {phase?:string;operation?:string};
  return phase==='prepare'&&(error instanceof RuntimeRecoveryHold||operation==='hook_recovery_hold'||
    error.code==='native_thread_unconfirmed'||error.code==='native_thread_wedged');
}


export function unverifiedHookOutput(host:Host,event:string,input:Record<string,unknown>,changed=false){
  if(event==='UserPromptSubmit'){
    if(isEmbeddedWake(input.prompt))return{continue:false};
    if(hookControlPrompt(input.prompt))
      return{decision:'block',reason:changed?'窗口状态刚刚变化，这条 nxbridge 命令没有执行，请在这个窗口再输入一次。':'暂时确认不了这个窗口的进程身份，这条 nxbridge 命令没有执行，请稍后再输入一次。'};
  }
  const message=(input.tool_input as {message?:unknown}|undefined)?.message;
  if(event==='PreToolUse'&&(host==='claude'||typeof message==='string'&&message.includes('nxref:')))
    return{hookSpecificOutput:{hookEventName:event,permissionDecision:'deny',permissionDecisionReason:changed?'window state just changed; not executed; retry':'window process identity unverifiable right now (transient); not executed; retry later'}};
  return{};
}
