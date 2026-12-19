import {BridgeError} from '../../shared/errors.js';
import {JsonObjectProjection,decodeJsonText,type JsonProjection} from '../../shared/json-object-projection.js';
import {REFERENCE_BYTES} from '../../shared/message-content.js';
import {completionWakeId,isEmbeddedWake,type PluginHost} from '../../types.js';
import {hookControlPrompt} from './hook-output.js';

const COMMAND_BYTES=32*1024*1024;
const IPC_BYTES=2*1024*1024;
const contextFields=new Set(['hook_event_name','session_id','transcript_path','agent_id','agent_transcript_path','agent_type','via',
  'turn_id','cwd','permission_mode','model','source','tool_name','tool_use_id','stop_hook_active','reason']);
type HookInput=Record<string,any>;
export const needsReferenceDeny=(input:any)=>input?.hook_event_name==='PreToolUse'&&typeof input?.tool_input?.message==='string'&&input.tool_input.message.includes('nxref:');

export function checkHookRequest(body:string):void{
  if(Buffer.byteLength(body)>IPC_BYTES)throw new BridgeError('input_too_large','命令 hook 请求超过 2 MiB，未提交。');
}


export function projectCommandInput(host:PluginHost,input:HookInput,bytes:number):void{
  if(host==='codex'){

    delete input.actor;delete input.context_key;delete input.agent_path;
    const event=input.hook_event_name;
    if(event==='Stop'||event==='SubagentStop'&&typeof input.last_assistant_message==='string'&&Buffer.byteLength(input.last_assistant_message)>REFERENCE_BYTES)
      delete input.last_assistant_message;
    if(event==='PermissionRequest')delete input.tool_input;
    if(bytes>IPC_BYTES/2&&['UserPromptSubmit','Stop','PermissionRequest','SubagentStop','PreToolUse','SessionStart','SessionEnd','Interrupt'].includes(event)){

      const body=event==='SubagentStop'?'last_assistant_message':event==='UserPromptSubmit'?'prompt':needsReferenceDeny(input)?'tool_input':undefined;
      for(const key of Object.keys(input))if(key!==body&&!contextFields.has(key))delete input[key];

      if(event==='UserPromptSubmit'&&typeof input.prompt==='string'&&!hookControlPrompt(input.prompt)&&!isEmbeddedWake(input.prompt))
        input.prompt=/\S/u.exec(input.prompt)?.[0]??'';
    }
  }
  if(bytes>IPC_BYTES/2)checkHookRequest(JSON.stringify(input));
}

const invalid=()=>new BridgeError('invalid_hook_input','命令 hook 未收到完整、无歧义的 UTF-8 事件。');
const tooLarge=()=>new BridgeError('input_too_large','命令 hook 输入超过 32 MiB，未提交本次事件。');
enum Field {Skip,Root,Value,Prompt}
const projectedEvents=new Set(['UserPromptSubmit','Stop','PermissionRequest','SubagentStop']);


class Prompt {
  private wake?:string='';
  private completion=false;
  private control='';
  private decoder=new TextDecoder('utf-8',{ignoreBOM:true});

  push(raw:string):void{
    if(this.wake===undefined&&this.control.length>=64)return;
    const text=raw.startsWith('\\')?decodeJsonText(raw):this.decoder.decode(Buffer.from(raw,'latin1'),{stream:true});

    if(this.wake!==undefined){
      const prompt=this.wake+text;
      if(prompt.length<=256)this.wake=prompt;
      else if(completionWakeId(prompt)){this.completion=true;this.wake=undefined;}
      else if(isEmbeddedWake(prompt))this.wake=prompt.slice(0,256)+']';
      else this.wake=isEmbeddedWake(prompt+']')?prompt.slice(0,256):undefined;
    }
    if(this.control.length<64){
      const words=this.control.endsWith(' ')?text.trimStart():text;
      this.control+=words.replace(/\s+/g,' ').slice(0,64-this.control.length);
    }
  }
  get embedded(){return this.completion||isEmbeddedWake(this.wake);}
  get command(){return hookControlPrompt(this.control);}
  get ordinary(){return /\S/u.exec(this.control)?.[0]??'';}
}


export class CommandInput implements JsonProjection {
  private parser=new JsonObjectProjection(this);
  private utf8=new TextDecoder('utf-8',{fatal:true});
  private malformed=false;
  private seen=new Set<string>();
  private context:HookInput={};
  private key='';
  private raw?:string;
  private prompt?:Prompt;
  private tool=false;
  private submit=false;
  private ambiguousPrompt=false;
  private metadataBytes=0;
  bytes=0;
  get event():string|undefined{return this.tool?'PreToolUse':this.submit?'UserPromptSubmit':this.context.hook_event_name;}

  constructor(private host:string|undefined,private active:(event?:string)=>void=()=>{},private limit=COMMAND_BYTES){}

  field(parent:Field,key?:string):Field{
    if(parent!==Field.Root||!key||!contextFields.has(key)&&!['prompt','last_assistant_message','tool_input'].includes(key))return Field.Skip;
    if(this.seen.has(key)){this.malformed=true;if(key==='prompt')this.ambiguousPrompt=true;}
    this.seen.add(key);this.key=key;
    return key==='prompt'?Field.Prompt:key==='tool_input'?Field.Skip:Field.Value;
  }
  start(field:Field,marker:string):boolean{
    this.raw=undefined;
    if(marker==='n')return false;
    if(this.key==='stop_hook_active'){
      if(marker!=='t'&&marker!=='f')this.malformed=true;
      return true;
    }
    if(field===Field.Prompt){
      if(marker!=='"'){this.malformed=true;return false;}
      this.prompt??=new Prompt();return true;
    }
    if(marker!=='"'){this.malformed=true;return false;}
    this.raw='';return true;
  }
  text(field:Field,raw:string):void{
    if(field===Field.Prompt){this.prompt!.push(raw);return;}
    if(this.raw===undefined)return;

    const answer=this.key==='last_assistant_message',limit=answer?6*REFERENCE_BYTES:64*1024;
    if(this.raw.length+raw.length<=limit)this.raw+=raw;
    else{this.raw=undefined;if(!answer)this.malformed=true;}
  }
  end(field:Field,value?:string):void{
    if(field===Field.Prompt)return;
    if(this.key==='stop_hook_active'){
      if(value)this.context.stop_hook_active=value==='true';
      return;
    }
    if(this.raw===undefined)return;
    const text=decodeJsonText(this.raw);
    if(this.key==='last_assistant_message'){
      if(Buffer.byteLength(text)<=REFERENCE_BYTES)this.context.last_assistant_message=text;
      return;
    }
    this.metadataBytes+=this.raw.length;
    if(this.metadataBytes>256*1024)this.malformed=true;
    if(this.key==='hook_event_name'){
      if(!this.event)this.active(text);
      this.tool ||= text==='PreToolUse';
      this.submit ||= text==='UserPromptSubmit';
    }
    this.context[this.key]=text;
  }


  failure():object{
    if(this.tool)return{hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',
      permissionDecisionReason:'nxbridge could not verify the complete tool input. Tool did not run.'}};
    if(this.submit&&this.prompt?.embedded)return{continue:false};
    if(this.submit&&(this.ambiguousPrompt||this.prompt?.command))return{decision:'block',reason:'命令 hook 输入无法完整核验，未执行 nxbridge 命令。'};
    return{};
  }

  private project():HookInput{
    const event=this.event!,input=this.context;
    if(this.host!=='codex'||!projectedEvents.has(event))throw tooLarge();

    if(input.session_id===undefined||event==='SubagentStop'&&input.agent_id===undefined)throw invalid();
    for(const key of ['session_id','turn_id','agent_id','agent_transcript_path','transcript_path','tool_use_id'])
      if(input[key]!==undefined&&(!input[key].trim()||input[key].includes('\0')))throw invalid();
    if(event!=='SubagentStop')delete input.last_assistant_message;
    if(event==='UserPromptSubmit'){
      if(!this.prompt)throw invalid();
      if(this.prompt.embedded||this.prompt.command)throw tooLarge();
      input.prompt=this.prompt.ordinary;
    }
    return input;
  }

  async read(stdin:AsyncIterable<Buffer>):Promise<HookInput>{
    const parts:Buffer[]=[];
    for await(const chunk of stdin){
      if(!this.bytes&&chunk.length)this.active();
      this.bytes+=chunk.length;
      if(this.bytes<=this.limit)parts.push(chunk);
      else if(parts.length)parts.length=0;

      try{this.utf8.decode(chunk,{stream:true});}catch{this.malformed=true;}
      this.parser.push(chunk);
    }
    try{this.utf8.decode();}catch{this.malformed=true;}
    if(this.malformed||!this.parser.finish()||!this.event)throw invalid();
    if(this.bytes>this.limit)return this.project();

    try{return JSON.parse(Buffer.concat(parts,this.bytes).toString('utf8'));}catch{throw invalid();}
  }
}
