import {BridgeError,describeError,referenceDeny} from '../../shared/errors.js';
import {claudeFallbackTool} from '../../hosts/claude/mcp-authority.js';
import {isEmbeddedWake,type Host} from '../../types.js';
import {brokerStartBlocked,CLAUDE_END_FAILURE,codexSessionAnchor,hookControlPrompt,hookTimeoutMessage,localHookCommand} from './hook-output.js';
import {CommandInput,needsReferenceDeny,projectCommandInput} from './hook-input.js';
import {hookBudget,hookStartedAt} from '../../shared/time-budget.js';

function hookErrorResult(rawHost:string|undefined,input:any,error:unknown,reason='hook result unconfirmed'):unknown{
  const control=input?.hook_event_name==='UserPromptSubmit'&&(rawHost==='codex'||!input.agent_id&&!input.agent_transcript_path)&&hookControlPrompt(input.prompt);
  const authorization=rawHost==='claude'&&input?.hook_event_name==='PreToolUse'&&claudeFallbackTool(input.tool_name);
  const denied=needsReferenceDeny(input)?referenceDeny(reason):authorization?'nxbridge could not verify authorization. Tool did not run.':undefined;
  const result=control?{decision:'block',reason:'nxbridge 命令结果尚未确认：'+describeError(error)}:
    input?.hook_event_name==='UserPromptSubmit'&&isEmbeddedWake(input.prompt)?{continue:false}:
    denied?{hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:denied}}:{};
  return rawHost==='codex'?codexSessionAnchor(input,result):result;
}


export async function hookCommand(args:string[],execute:(host:Host,input:any,provided:(ack:()=>Promise<void>)=>void)=>Promise<unknown>):Promise<void>{
  const hostIndex=args.indexOf('--host'),rawHost=hostIndex<0?undefined:args[hostIndex+1];let input:any,writing=false,flushed=false,expired=false,guard:NodeJS.Timeout|undefined,flushGuard:NodeJS.Timeout|undefined;
  const startedAt=hookStartedAt();
  let budget=hookBudget(rawHost,rawHost==='codex'?'SessionEnd':undefined);
  const remaining=(limit:number)=>limit-(performance.timeOrigin-startedAt)-performance.now();
  const reader=new CommandInput(rawHost,event=>arm(hookBudget(rawHost,event)));
  const failure=(error:unknown,reason?:string)=>input?hookErrorResult(rawHost,input,error,reason) as object:reader.failure();
  const write=(output:string)=>{
    writing=true;
    return new Promise<boolean>(resolve=>{
      const failed=()=>{process.exitCode=1;if(expired)process.exit(1);resolve(false);};

      process.stdout.once('error',failed);
      try{process.stdout.write(output,error=>{
        if(error){failed();return;}
        process.stdout.off('error',failed);
        flushed=true;if(expired)process.exit(0);resolve(true);
      });}catch{process.stdout.off('error',failed);failed();}
    });
  };

  const expire=()=>{
    expired=true;if(flushed){process.exit(0);return;}

    flushGuard=setTimeout(()=>process.exit(1),150);
    if(!writing){
      const marker=hookTimeoutMessage(budget.hostSeconds);
      if(reader.event==='SessionEnd'){process.stderr.write((rawHost==='claude'?CLAUDE_END_FAILURE:marker)+'\n',()=>process.exit(1));return;}
      const error=new BridgeError('timeout','本次 hook 已到总时间上限，结果尚未确认。');
      process.stderr.write('nxbridge hook：'+error.message+'\n');
      void write(JSON.stringify({...failure(error),systemMessage:marker})+'\n');
    }
  };

  const arm=(next:typeof budget)=>{
    if(expired||guard&&budget===next||rawHost!=='codex'&&rawHost!=='claude')return;
    clearTimeout(guard);budget=next;
    guard=setTimeout(expire,Math.max(0,remaining(budget.process)));
  };
  arm(budget);
  try{
    input=await reader.read(process.stdin);
    let acknowledge:(()=>Promise<void>)|undefined;
    if(rawHost!=='claude'&&rawHost!=='codex')throw new BridgeError('invalid_arguments','hook 宿主必须为 claude 或 codex。');
    projectCommandInput(rawHost,input,reader.bytes);

    if(expired)return;
    if(remaining(budget.request)<=0){expire();return;}
    const host=rawHost,value=await execute(host,input,ack=>{acknowledge=ack;});
    if(writing)return;

    const local=host==='codex'&&input.hook_event_name==='UserPromptSubmit'&&localHookCommand(input.prompt);
    if(local&&(value as {decision?:string}|undefined)?.decision!=='block'){
      await write(JSON.stringify({decision:'block',reason:'这条 nxbridge 命令可能已经执行，但结果还没确认。先输入 nxbridge status 看看，再决定要不要重新输入。'})+'\n');
      return;
    }
    const result=host==='codex'?codexSessionAnchor(input,value):value;
    if(!await write(JSON.stringify(result,null,2)+'\n'))return;
    try{await acknowledge?.();}catch(error){process.stderr.write('nxbridge 通知回执：'+describeError(error)+'\n');}
  }catch(error){
    if(expired)return;
    if(rawHost==='claude'&&reader.event==='SessionEnd'){
      process.stderr.write(CLAUDE_END_FAILURE+'\n');process.exitCode=1;
    }else{
      if(!brokerStartBlocked(error))process.stderr.write('nxbridge hook：'+describeError(error)+'\n');

      let reason:string|undefined;
      if(!writing&&needsReferenceDeny(input)){
        try{reason=(await import('./hook-control.js')).modelError(error).message;}catch{}
      }
      if(!writing)await write(JSON.stringify(failure(error,reason),null,2)+'\n');
    }
  }finally{clearTimeout(guard);if(!expired)clearTimeout(flushGuard);}
}
