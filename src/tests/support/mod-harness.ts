import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {PACKAGE_ROOT} from '../../shared/package-location.js';
import {RUNTIME_NOTICE_SUMMARY} from '../../broker/health/runtime-notice-delivery.js';

export const questionInputs:unknown[]=[];

export async function harness(options:{deferPrompts?:boolean;noticeTurnId?:string;noticeBody?:string;startNoticeBeforeReceipt?:boolean;store?:Map<string,unknown>}={}){
  const store=options.store??new Map<string,unknown>();
  let lastSelection:any;const timeouts=new Map<string,number|undefined>(),launches:{args:string[];options:{stdin?:string;timeoutMs?:number;cwd?:string}|undefined}[]=[];
  const handlers:{event:string;filter:any;run:Function;recover?:Function}[]=[],checks:any[]=[],calls:any[]=[],nativeCalls:any[]=[],statuses:(string|undefined)[]=[],toasts:string[]=[],logs:string[]=[],ticks:Function[]=[],prompts:any[]=[],appends:any[]=[];
  const mod=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/register.js')).href);
  const control=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);
  mod.register((event:string,filter:unknown,run?:Function)=>{const handler={event,filter:run?filter:undefined,run:run??filter as Function,recover:undefined as Function|undefined};assert.ok(handler.filter||!handlers.some(h=>h.event===event&&!h.filter),'原生 Mod 不允许重复的通用事件钩子');handlers.push(handler);return{catch:(recover:Function)=>{handler.recover=recover;}};});
  let failure:string|undefined,waitResult:any={status:'needs_user'},nativeResult:any={result:{answers:{问题:'用户'}}},sessionId='session',uiFailure:Error|undefined,uiDirect:unknown;
  const responses:Record<string,unknown>={},errors:Record<string,string>={};
  const queuedPrompts:any[]=[],commandRuns:any[]=[],deferred:Function[]=[];
  const registeredTools:any[]=[];
  const consumePrompt=(input:any)=>input.skipHooks?(prompts.push(input),Promise.resolve({text:input.text})):run('prompt.submit',{...input,origin:input.origin??{kind:'plugin',name:'nxbridge'}},async(e:any)=>{const stored=input.isMeta&&!input.turnId?{...e,text:input.text}:e;prompts.push(stored);if(options.startNoticeBeforeReceipt)await run('turn.start',{turnId:'wake',text:stored.text});return responses.prompt??{text:stored.text,context:stored.context,origin:stored.origin};});
  const $={
    settings:{read:async(args:any)=>{const all=(responses.settings??{}) as Record<string,any>;if(args?.source)return all[args.source]??{};if(args?.key)return all.merged?.[args.key];return all.merged??{};}},
    session:{id:async()=>sessionId,version:async()=>{const version=responses['session-version']??'2.1.337';if(version instanceof Error)throw version;return typeof version==='object'?version:{version};},info:async()=>({transcriptPath:'/current-transcript.jsonl'}),identity:async()=>{const identity=(responses as any)['session-identity'];if(identity instanceof Error)throw identity;return typeof identity==='function'?identity():identity??{kind:'none'};},model:async()=>{const model=(responses as any)['session-model'];if(model instanceof Error)throw model;return typeof model==='function'?model():model;},cwd:async()=>'/project',surfaces:async()=>(responses.surfaces as string[]|undefined)??[],usage:async()=>{const usage=(responses as any)['session-usage'];if(usage instanceof Error)throw usage;return usage??{context:{window:1000000}};},messages:async(args:any)=>{const rows=(responses as any).messages;if(rows instanceof Error)throw rows;return typeof rows==='function'?rows(args):rows??[];},append:async(input:unknown)=>{appends.push(input);return{};}},env:{get:async(name?:string)=>{const env=(responses as any).env;if(env&&name!==undefined&&Object.hasOwn(env,name)){if(env[name] instanceof Error)throw env[name];return env[name];}return name==='CLAUDE_CODE_EFFORT_LEVEL'?(responses as any)['effort-env']:'/tmp/inbox';}},plugin:{root:'/plugin'},
    fs:{stat:async(file:string)=>({size:Buffer.byteLength((responses.files as Record<string,string>|undefined)?.[file]??''),mtimeMs:0}),read:async(file:string,options?:{as?:'bytes';offset?:number;length?:number})=>{
      const files=responses.files as Record<string,string>|undefined;
      if(files&&file in files){const offset=options?.offset??0,bytes=Buffer.from(files[file]!).subarray(offset,options?.length===undefined?undefined:offset+options.length);return options?.as==='bytes'?{base64:bytes.toString('base64')}:bytes.toString('utf8');}
      if(file==='/plugin/runtime.json')return JSON.stringify({home:'/bridge-home'});
      throw Error('missing '+file);
    }},agent:{list:async()=>[{id:'child',kind:'local_agent',taskStatus:'completed'}]},

    store:{get:async(key:string)=>store.get(key),set:async(key:string,value:unknown)=>{store.set(key,JSON.parse(JSON.stringify(value)));},delete:async(key:string)=>{store.delete(key);},keys:async()=>[...store.keys()]},
    prompt:{media:async(args:any)=>{const media=(responses as any).media;if(media instanceof Error)throw media;return typeof media==='function'?media(args):media??{deny:'no submission in flight'};},submit:async(input:any)=>{const pending={...input,skipHooks:true};if(options.deferPrompts){queuedPrompts.push(pending);return{};}return consumePrompt(pending);}},
    tool:{check:async(args:any)=>{checks.push(args);const verdict=(responses as any)['tool-check'];if(verdict instanceof Error)throw verdict;return verdict??{decision:'ask'};},register:async(spec:{name:string})=>{registeredTools.push(spec);return{tool:'mcp__nxbridge__'+spec.name};},call:async()=>{throw Error('原生表单必须使用 ui.ask');}},command:{register:async()=>{},run:async(input:any)=>{
      commandRuns.push(input);
      const response=responses[input.command==='effort'?'effort-current':input.command];
      if(response instanceof Error)throw response;
      return typeof response==='function'?response(input):response??{text:input.command==='reload-plugins'?'Reloaded: 1 plugin':''};
    }},ui:{status:(text:string|undefined)=>statuses.push(text),toast:(text:string)=>toasts.push(text),log:(text:string,options:{to?:string})=>{assert.equal(options?.to,'debug');logs.push(text);},ask:async(question:string,options:any)=>{

      if(uiDirect!==undefined){if(uiDirect instanceof Error)throw uiDirect;return uiDirect;}
      const result=await run('tool.call',{tool:'AskUserQuestion',questions:[{question,header:options.header,options:options.options?.map((label:string)=>({label,description:''})),multiSelect:options.multiSelect===true}]},async(input:unknown)=>{nativeCalls.push(input);if(nativeResult instanceof Error)throw nativeResult;return typeof nativeResult==='function'?nativeResult(input):nativeResult;});
      if(uiFailure)throw uiFailure;
      if(result.deny)throw Error(result.deny);
      return result.result?.answers?.[question]??'';
    }},clock:{sleep:(ms:number,options:{signal:AbortSignal})=>sleep(ms,undefined,options),every:(_ms:number,fn:Function)=>ticks.push(fn),after:(_ms:number,fn:Function)=>{deferred.push(fn);return{cancel:()=>{const index=deferred.indexOf(fn);if(index>=0)deferred.splice(index,1);}};}},
    process:{run:async(args:string[],processOptions?:{stdin?:string;timeoutMs?:number;cwd?:string})=>{
      launches.push({args,options:processOptions});
      const input=JSON.parse(processOptions?.stdin??args.at(-1)!);calls.push(input);timeouts.set(input.operation,processOptions?.timeoutMs);
      if(args.at(-1)==='question-control')questionInputs.push(input);

      const stderr=errors[input.operation]??failure??(input.operation.startsWith('formation-')&&!(input.operation in responses)?JSON.stringify({code:'unknown_mod_operation',message:'不支持的 Mod 操作。'}):undefined);
      let response=responses[input.operation]??(input.operation==='user'?{native_allowed:true}:input.operation==='selection-resolve'?lastSelection:input.operation==='monitor-prepare'?{notices:((responses.monitor as any)?.notices??[]).filter((n:any)=>n.id===input.notice_id)}:undefined);
      if(!stderr&&input.operation==='monitor-enqueue'&&response===undefined){
        const pending={text:`<cross-session-message from-name="nxbridge runtime monitor (nxbridge:claude)">\n[nxbridge system_notice source=runtime_monitor notice_id=${input.notice_id}]\n${options.noticeBody??RUNTIME_NOTICE_SUMMARY}\n</cross-session-message>`,origin:{kind:'peer'},isMeta:true,...(options.noticeTurnId?{turnId:options.noticeTurnId}:{})};
        if(options.deferPrompts)queuedPrompts.push(pending);else await consumePrompt(pending);response={queued:true};
      }
      const value=stderr?undefined:typeof response==='function'?await response(input):response??(input.operation==='turn-completed'?{recorded:true}:{message_id:'saved-message',paired:true,partner:{state:'ready'}});

      if(value?.status==='selection_required')lastSelection=value;
      return stderr?{exitCode:1,stderr}:{exitCode:0,stdout:JSON.stringify(value)};
    },spawn:async function*(options:{input:string}){questionInputs.push(JSON.parse(options.input));yield{stream:'stdout',text:JSON.stringify(waitResult)};return{code:0,signal:null};}},
  };
  const run=(event:string,e:any,next:Function=event==='prompt.submit'?async(input:any)=>({text:input.text??'',origin:input.origin}):async()=>({}),signal=new AbortController().signal)=>{
    const matching=handlers.filter(h=>h.event===event&&(!h.filter||Object.entries(h.filter).every(([k,v])=>e[k]===v)));
    const invoke=(index:number,input:any):any=>{
      if(index===matching.length)return next(input);
      const h=matching[index]!,wrapped=Object.assign((changed:any)=>{wrapped.called=true;return invoke(index+1,changed);},{signal,called:false,budget:{ms:0,remainingMs:hookBudget}});
      const result=h.run($,input,wrapped);
      return h.recover?Promise.resolve(result).catch(error=>h.recover!($,input,Object.assign(wrapped,{error}))):result;
    };
    return invoke(0,e);
  };
  let hookBudget=Infinity;
  const recoverSend=(e:any,error:Error)=>handlers.find(handler=>handler.event==='tool.call'&&handler.filter?.tool==='SendMessage')!.recover!($,e,{error,signal:AbortSignal.abort(),called:false});
  const runningTicks=new Set<Function>();

  return{$,snapshot:(operation='status')=>control.call($,operation),tools:registeredTools,timeouts,launches,checks,calls,nativeCalls,statuses,toasts,logs,prompts,appends,commandRuns,recoverSend,flush:async()=>{for(const fn of deferred.splice(0))await fn();},consumePrompt:async()=>{assert.ok(queuedPrompts.length,'没有待消费的原生提示');return consumePrompt(queuedPrompts.shift());},session:(id:string)=>{sessionId=id;},tick:async(which?:'monitor'|'status')=>{for(const fn of which?[ticks[which==='monitor'?0:1]!]:ticks){if(runningTicks.has(fn))continue;runningTicks.add(fn);try{await fn();}finally{runningTicks.delete(fn);}}},run,fail:(detail?:unknown)=>{failure=detail?JSON.stringify(detail):'断连';},error:(operation:string,detail:unknown)=>{errors[operation]=JSON.stringify(detail);},nativeResult:(value:unknown)=>{nativeResult=value;},uiFailure:(value:Error)=>{uiFailure=value;},uiDirect:(value:unknown)=>{uiDirect=value;},response:(operation:string,value:unknown)=>{responses[operation]=value;},waitResult:(value:unknown)=>{waitResult=value;},budget:(ms:number)=>{hookBudget=ms;}};
}
