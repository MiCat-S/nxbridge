import type {Readable,Writable} from 'node:stream';
import type {Transport} from '@modelcontextprotocol/sdk/shared/transport.js';
import {JSONRPCMessageSchema,type JSONRPCMessage,type RequestId} from '@modelcontextprotocol/sdk/types.js';
import {JsonObjectProjection,decodeJsonText,type JsonProjection} from '../../shared/json-object-projection.js';
import {ProjectedJsonLines,type ProjectedJsonLine} from '../../shared/projected-json-lines.js';
import type {Host} from '../../types.js';
import {CODEX_HOOK_TOOL} from '../hooks/mcp-hook.js';

const MCP_LINE_BYTES=32*1024*1024;
enum Field {Skip,Root,Version,Id,Method,Params,Name,Meta,Thread,Arguments,Session,Event}
interface Envelope {id:RequestId;hook:boolean}


class OversizeRequest implements JsonProjection {
  private parser=new JsonObjectProjection(this);
  private seen=new Set<Field>();
  private invalid=false;
  private invalidHook=false;
  private raw?:string;
  private id?:RequestId;
  private values=new Map<Field,string>();

  push(bytes:Buffer):void{this.parser.push(bytes);}
  field(parent:Field,key?:string):Field{
    if(parent===Field.Params){
      if(key==='name')return Field.Name;
      if(key==='_meta')return Field.Meta;
      if(key==='arguments')return Field.Arguments;
    }
    if(parent===Field.Meta&&key==='threadId')return Field.Thread;
    if(parent===Field.Arguments){
      if(key==='hook_event_name')return Field.Event;
      if(key==='session_id')return Field.Session;
    }
    if(parent===Field.Root){
      switch(key){
        case 'jsonrpc':return Field.Version;
        case 'id':return Field.Id;
        case 'method':return Field.Method;
        case 'params':return Field.Params;
        default:this.invalid=true;
      }
    }
    return Field.Skip;
  }
  start(position:Field,marker:string):boolean{
    if(this.seen.has(position)){
      if(position<=Field.Method)this.invalid=true;
      else this.invalidHook=true;
    }
    this.seen.add(position);
    if(position===Field.Params||position===Field.Meta||position===Field.Arguments){
      if(marker!=='{')this.invalidHook=true;
      return false;
    }
    if(position===Field.Id&&/[-0-9]/.test(marker)){this.raw=undefined;return true;}
    if(marker!=='"'){
      if(position<=Field.Method)this.invalid=true;
      else this.invalidHook=true;
      return false;
    }
    this.raw='';
    return true;
  }
  text(_position:Field,raw:string):void{
    if(this.raw!==undefined)this.raw=this.raw.length+raw.length<=4096?this.raw+raw:undefined;
  }
  end(position:Field,number?:string):void{
    if(position===Field.Params||position===Field.Meta||position===Field.Arguments)return;
    if(position===Field.Id){
      if(this.raw!==undefined)this.id=decodeJsonText(this.raw);
      else if(number!==undefined&&Number.isSafeInteger(Number(number)))this.id=Number(number);
    }else if(this.raw!==undefined)this.values.set(position,decodeJsonText(this.raw));
  }
  finish():Envelope|undefined{
    const fields=this.values;
    if(!this.parser.finish()||this.invalid||fields.get(Field.Version)!=='2.0'||this.id===undefined||!this.seen.has(Field.Method))return;

    const hook=!this.invalidHook&&fields.get(Field.Method)==='tools/call'&&fields.get(Field.Name)===CODEX_HOOK_TOOL&&
      fields.get(Field.Event)==='PostToolUse'&&!!fields.get(Field.Thread)&&!!fields.get(Field.Session);
    return{id:this.id,hook};
  }
}


export class McpStdioTransport implements Transport {
  onmessage?:Transport['onmessage'];
  onerror?:Transport['onerror'];
  onclose?:Transport['onclose'];
  private lines:ProjectedJsonLines<Envelope>;
  private started=false;
  private closed=false;
  private writing=0;

  constructor(private host:Host,private input:Readable=process.stdin,private output:Writable=process.stdout,limit=MCP_LINE_BYTES){
    this.lines=new ProjectedJsonLines(limit,()=>new OversizeRequest());
  }
  async start():Promise<void>{
    if(this.started||this.closed)throw new Error('MCP 标准输入不能重复启动。');
    this.started=true;
    this.output.once('error',this.failed);
    this.input.on('error',this.failed).once('end',this.ended).once('close',this.ended).on('data',this.read);
  }
  private ended=()=>{void this.close();};
  private failed=(error:Error)=>{
    if(!this.closed){this.onerror?.(error);this.ended();}
  };
  private read=(chunk:Buffer)=>{this.lines.push(chunk,this.accept);};
  private accept=(line:ProjectedJsonLine<Envelope>)=>{
    if(this.closed)return false;
    if(line.kind==='empty')return;
    if(line.kind==='row'){
      try{this.onmessage?.(JSONRPCMessageSchema.parse(line.row));return;}
      catch{                         }
    }
    if(line.kind!=='projection'){
      this.onerror?.(new Error('MCP 收到无法解析的消息。'));
      process.stderr.write('nxbridge MCP 已忽略无效或无法识别请求编号的消息。\n');
      return;
    }
    const {id,hook}=line.row;
    const quiet=hook&&this.host==='codex';
    if(quiet)process.stderr.write('nxbridge MCP 跳过超限的 Codex hook，本次事件未采集。\n');

    void this.write(quiet?{jsonrpc:'2.0',id,result:{content:[{type:'text',text:'{}'}]}}:
      {jsonrpc:'2.0',id,error:{code:-32600,message:'MCP 请求超过单行大小限制，未执行。'}}).catch(this.failed);
  };
  private write(message:JSONRPCMessage):Promise<void>{
    return new Promise((resolve,reject)=>{
      if(this.closed){reject(new Error('MCP 连接已关闭。'));return;}
      const data=JSON.stringify(message)+'\n';
      this.writing++;
      try{
        this.output.write(data,error=>{
          this.writing--;

          if(error){reject(error);return;}
          if(this.closed&&!this.writing)this.output.off('error',this.failed);
          resolve();
        });
      }catch(error){this.writing--;reject(error);}
    });
  }
  send(message:JSONRPCMessage):Promise<void>{return this.write(message);}
  async close():Promise<void>{
    if(this.closed)return;
    this.closed=true;
    this.input.off('data',this.read).off('end',this.ended).off('close',this.ended).off('error',this.failed);
    if(!this.input.listenerCount('data'))this.input.pause();

    if(!this.writing&&!this.output.errored)this.output.off('error',this.failed);
    this.onclose?.();
  }
}
