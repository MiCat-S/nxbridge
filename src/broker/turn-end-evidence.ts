import type {Endpoint,Peer} from '../types.js';
import type {RpcMessage} from '../ipc/rpc.js';
import {committedSendId,sendOutcome} from '../integration/mcp/send-outcome.js';
import {codexBridgeTool} from '../shared/codex-tool-name.js';

export interface TurnEndStats {
  startedAt:number;covered:boolean;actions:number;workTools:number;lastWorkAt?:number;
  partnerDriven?:boolean;partnerMessageIds?:string[];
}
interface RoomTrace {
  step:number;lastWorkStep:number;models:Set<string>;
  calls:Map<string,string|null|undefined>;sends:Map<string,number>;
  reads:Set<string>;pendingReads:Set<string>;
}
interface TurnTrace extends TurnEndStats {
  scope:string;turnId:string;items:Set<string>;completed?:boolean;observedMessages?:Set<string>;room?:RoomTrace;
}
export const turnNativeScope=(peer:Peer,endpoint:Endpoint)=>JSON.stringify([peer.sessionId,endpoint.address,endpoint.epoch,endpoint.bindingEpoch,endpoint.pid,endpoint.procStart]);
const plain=new Set(['userMessage','agentMessage','reasoning','functionCallOutput']);
const tools=/^(?:commandExecution|fileChange|webSearch|imageGeneration|imageView|computerCall|sleep|toolSearch|.*ToolCall|functionCall|customToolCall)$/;
const bridge=(item:any)=>['nxbridge','claude','bridge','codex','plugin_nxbridge_bridge','plugin_nxbridge_codex'].includes(item?.server??item?.namespace)||/^mcp__(?:nxbridge|claude|bridge|codex|plugin_nxbridge_(?:bridge|codex))__/.test(item?.name??'');


function sendReceipt(item:any):string|null|undefined{
  const content=item.result?.content;
  if(item.status!=='completed'||item.error||item.result?.isError||!Array.isArray(content)||content.length!==1||
    content[0]?.type!=='text'||typeof content[0].text!=='string')return;
  try{
    const result=JSON.parse(content[0].text);
    if(!result||result.reused||result.uncertain)return;
    if(result.send_outcome==='resolved'&&result.message_id===undefined&&result.persisted===undefined&&
      sendOutcome(result,undefined,true).send_outcome==='resolved')return null;
    if(result.send_outcome!=='accepted'||result.persisted!==true)return;
    const id=committedSendId(result);
    if(id===result.message_id)return id;
  }catch{                     }
}

const workItem=/^(?:commandExecution|fileChange|webSearch|imageGeneration|imageView|computerCall)$/;
const namedTool=/^(?:mcpToolCall|dynamicToolCall|collabAgentToolCall|functionCall|customToolCall)$/;
const nonWorkTool=/(?:^|\.|__)(?:sleep|wait|wait_?agent|tool_?search|send_message|receive_messages|read_messages)$/i;
const ROOM_IDS_MAX=32;


function readMessages(room:RoomTrace,item:any,peerId:string):boolean{
  const mcp=item.type==='mcpToolCall';
  if(mcp&&(item.status!=='completed'||item.error||item.result?.isError))return false;
  const output=mcp?item.result?.content:item.output;
  let complete=false;
  for(const block of Array.isArray(output)?output:[{type:'text',text:output}]){
    if(block?.type!=='text'&&block?.type!=='input_text')continue;
    if(typeof block.text!=='string')return false;

    if(!/^\s*\{/.test(block.text))continue;
    let data;
    try{data=JSON.parse(block.text);}catch{return false;}
    if(data.messages===undefined){
      if(Array.isArray(data.notices))complete=true;
      continue;
    }
    if(!Array.isArray(data.messages))return false;
    complete=true;
    for(const message of data.messages){
      if(message?.senderId===peerId)continue;
      const id=message?.message_id??message?.id;
      if(typeof id!=='string'||!id||id.length>128)return false;
      room.reads.add(id);
      if(room.reads.size>ROOM_IDS_MAX)return false;
    }
  }
  return complete;
}


function roomItem(trace:TurnTrace,room:RoomTrace,item:any,started:boolean,peerId:string):boolean{
  const {id,type}=item??{};
  if(type==='userMessage')return true;
  if(typeof id!=='string'||!id)return false;
  const seen=trace.items.has(id);
  if(type==='reasoning'||type==='agentMessage'){
    if(seen)return false;
    if(started&&!room.models.has(id))room.step++;
    room.models.add(id);
    return true;
  }
  if(room.models.has(id))return false;
  const mcp=type==='mcpToolCall',name=mcp?item.tool:item.name??item.tool,namespace=mcp?item.server:item.namespace;
  if(mcp&&(typeof namespace!=='string'||!namespace||typeof name!=='string'||!name))return false;
  const tool=codexBridgeTool(name,namespace);

  const operation=tool??(typeof name==='string'&&(bridge(item)||/^mcp__plugin_nxbridge_(?:bridge|codex)$/.test(namespace))?
    name.split('__').at(-1):undefined);
  if(operation==='send_message'){
    if(!mcp||tool!=='send_message'||seen&&!room.calls.has(id))return false;
    if(started){
      if(!seen)room.calls.set(id,undefined);
      return true;
    }
    const messageId=sendReceipt(item),prior=room.calls.get(id);
    if(messageId===undefined)return false;
    if(prior!==undefined)return prior===messageId;

    if(messageId!==null){
      if(room.sends.size>=16||room.sends.has(messageId))return false;
      room.sends.set(messageId,room.step);
    }
    room.calls.set(id,messageId);
    return true;
  }
  if(room.calls.has(id))return false;
  if(operation==='read_messages'||operation==='receive_messages'){
    if(started){
      if(mcp&&!seen)room.pendingReads.add(id);
    }else if(mcp||type==='functionCallOutput'){
      if(mcp)room.pendingReads.delete(id);
      return readMessages(room,item,peerId);
    }
    return true;
  }
  if(type==='functionCallOutput'||type==='sleep'||type==='toolSearch')return true;
  const named=namedTool.test(type);
  if(!named&&!workItem.test(type))return false;
  if(!started||seen||!room.sends.size||!trace.observedMessages?.size||operation||bridge(item))return true;
  if(named&&(typeof name!=='string'||!name||namespace==='clock'||nonWorkTool.test(name)))return true;
  room.lastWorkStep=room.step;
  return true;
}


export class TurnEndEvidence {
  private traces=new Map<string,TurnTrace>();
  private partners=new Map<string,{scope:string;turnId:string;ids:string[]}>();
  prune(peers:ReadonlyMap<string,unknown>):void{
    for(const records of [this.traces,this.partners])for(const id of records.keys())if(!peers.has(id))records.delete(id);
  }
  private begin(peer:Peer,endpoint:Endpoint,turnId:string,covered:boolean):void{
    const scope=turnNativeScope(peer,endpoint),previous=this.traces.get(peer.id);
    if(previous?.scope===scope&&previous.turnId===turnId)return;
    const value:TurnTrace={scope,turnId,startedAt:Date.now(),covered,actions:0,workTools:0,items:new Set()};
    if(covered)value.room={step:1,lastWorkStep:0,models:new Set(),calls:new Map(),sends:new Map(),reads:new Set(),pendingReads:new Set()};
    const partner=this.partners.get(peer.id);this.partners.delete(peer.id);
    if(partner?.scope===scope&&partner.turnId===turnId){value.partnerDriven=true;value.partnerMessageIds=partner.ids;}
    this.traces.set(peer.id,value);
  }

  startedFromHook(peer:Peer,endpoint:Endpoint,turnId:string):void{this.begin(peer,endpoint,turnId,false);}
  observe(peer:Peer,endpoint:Endpoint,message:RpcMessage):void {
    const p=message.params??{},turnId=p.turn?.id??p.turnId,method=message.method;
    let value=this.traces.get(peer.id);
    if(method==='turn/started'&&typeof turnId==='string'){
      this.begin(peer,endpoint,turnId,true);return;
    }
    if(!value||value.scope!==turnNativeScope(peer,endpoint)||turnId&&value.turnId!==turnId||value.completed)return;
    if(method==='error'){value.covered=false;return;}
    if(method==='turn/completed'){
      value.completed=true;

      if(turnId!==value.turnId||p.turn?.status!=='completed')value.covered=false;
      return;
    }
    if(method!=='item/started'&&method!=='item/completed')return;
    const item=p.item,type=item?.type;
    if(value.room&&(turnId!==value.turnId||!roomItem(value,value.room,item,method==='item/started',peer.id)))delete value.room;
    if(plain.has(type))return;
    if(type==='contextCompaction'){value.covered=false;return;}
    if(!tools.test(type??'')){value.covered=false;return;}
    const id=typeof item.id==='string'?item.id:undefined;
    if(!id){value.covered=false;return;}
    if(!value.items.has(id)){
      value.items.add(id);value.actions++;
      if(!bridge(item))value.workTools++;
    }
    if(!bridge(item))value.lastWorkAt=Date.now();
  }
  partner(peer:Peer,endpoint:Endpoint,turnId:string,messageIds:string[]=[]):void {
    const value=this.traces.get(peer.id);
    const scope=turnNativeScope(peer,endpoint);
    if(value?.scope===scope&&value.turnId===turnId){value.partnerDriven=true;value.partnerMessageIds=messageIds;}
    else this.partners.set(peer.id,{scope,turnId,ids:messageIds});
  }
  observedMessage(peer:Peer,endpoint:Endpoint,turnId:string,id:string):void{
    const value=this.traces.get(peer.id);
    if(value?.scope!==turnNativeScope(peer,endpoint)||value.turnId!==turnId||value.completed)return;
    (value.observedMessages??=new Set()).add(id);
  }
  currentTaskMessages(peer:Peer,endpoint:Endpoint,turnId:string):readonly string[]{
    const value=this.traces.get(peer.id);
    return value?.scope===turnNativeScope(peer,endpoint)&&value.turnId===turnId&&!value.completed?
      [...value.observedMessages??[]]:[];
  }

  roomWork(peer:Peer,endpoint:Endpoint,turnId:string,completed:boolean):
    {roomMessageIds:string[];sends:{message_id:string;step:number}[];lastWorkStep:number}|undefined{
    const value=this.traces.get(peer.id),room=value?.room,ids=value?.observedMessages;
    if(!turnId||!value?.covered||value.scope!==turnNativeScope(peer,endpoint)||value.turnId!==turnId||
      !!value.completed!==completed||!room||!ids?.size||ids.size>ROOM_IDS_MAX||ids.has('')||room.pendingReads.size)return;
    for(const id of room.reads)if(!ids.has(id))return;
    for(const id of room.calls.values())if(id===undefined)return;
    const sends=Array.from(room.sends,([message_id,step])=>({message_id,step}));
    if(!sends.some(send=>send.step<room.lastWorkStep))return;
    return{roomMessageIds:[...ids],sends,lastWorkStep:room.lastWorkStep};
  }
  sent(peer:Peer,endpoint:Endpoint):void {
    const value=this.traces.get(peer.id);

    if(value?.scope===turnNativeScope(peer,endpoint)&&!value.completed)value.actions++;
  }
  get(peer:Peer,endpoint:Endpoint,turnId?:string,completed=false):TurnEndStats|undefined {
    const value=this.traces.get(peer.id);
    if(!value||value.scope!==turnNativeScope(peer,endpoint)||turnId&&value.turnId!==turnId||completed&&!value.completed)return;
    return{startedAt:value.startedAt,covered:value.covered,actions:value.actions,workTools:value.workTools,
      ...(value.lastWorkAt!==undefined?{lastWorkAt:value.lastWorkAt}:{}),...(value.partnerDriven?{partnerDriven:true,partnerMessageIds:value.partnerMessageIds}: {})};
  }
  disconnected(address:string,peers:Peer[],endpoint:(peer:Peer)=>Endpoint|undefined):void {
    for(const peer of peers){const current=endpoint(peer),trace=this.traces.get(peer.id);if(current?.address===address){this.partners.delete(peer.id);if(trace){trace.covered=false;trace.observedMessages?.clear();}}}
  }
}
