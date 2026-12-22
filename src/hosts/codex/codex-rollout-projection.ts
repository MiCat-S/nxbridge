import {JsonObjectProjection,decodeJsonText,type JsonProjection} from '../../shared/json-object-projection.js';

export interface RolloutProjection {
  type?:string;payloadType?:string;role?:string;turnId?:string;clientAuthored?:boolean;compactionOutput?:boolean;
  eventThreadId?:string|null;eventTurnId?:string|null;
  timestamp?:string;callId?:string;retainedTurnId?:string;sampledSequence?:number;historySequence?:number|null;hasContentItemKinds?:true;
  itemType?:string;itemId?:string;itemKind?:string;itemAgentId?:string;itemAgentPath?:string;
  inputImage?:true;
}

enum Position { Other, Root, Payload, Native, Metadata, Retained, RetainedId, EventItem, Type, PayloadType, Role, TurnId,
  ThreadId, EventTurnId, ClientAuthored, CompactionOutput, Timestamp, CallId, RetainedTurnId, SampledSequence, HistorySequence, ContentItemKinds,
  ItemType, ItemId, ItemKind, ItemAgentId, ItemAgentPath, Content, Block, BlockType, ImageUrl, Images, Image, Sources,
  Source, Provenance, SourceType, BlockKind, Author }

const fields:Partial<Record<Position,Record<string,Position>>>={
  [Position.Root]:{type:Position.Type,payload:Position.Payload,metadata:Position.Metadata,timestamp:Position.Timestamp},
  [Position.Payload]:{type:Position.PayloadType,role:Position.Role,thread_id:Position.ThreadId,turn_id:Position.EventTurnId,
    call_id:Position.CallId,item:Position.EventItem,internal_chat_message_metadata_passthrough:Position.Native,
    content:Position.Content,images:Position.Images,local_images:Position.Images,source:Position.Author},
  [Position.Native]:{turn_id:Position.TurnId,content_item_kinds:Position.ContentItemKinds,content_item_metadata:Position.Sources},
  [Position.Block]:{type:Position.BlockType,image_url:Position.ImageUrl,file_id:Position.ImageUrl},
  [Position.Source]:{provenance:Position.Provenance},
  [Position.Provenance]:{type:Position.SourceType},
  [Position.Metadata]:{client_authored:Position.ClientAuthored,compaction_output:Position.CompactionOutput,
    sampled_through_sequence:Position.SampledSequence,history_sequence:Position.HistorySequence,retained_source:Position.Retained},
  [Position.Retained]:{id:Position.RetainedId},
  [Position.RetainedId]:{turn_id:Position.RetainedTurnId},
  [Position.EventItem]:{type:Position.ItemType,id:Position.ItemId,kind:Position.ItemKind,agent_thread_id:Position.ItemAgentId,agent_path:Position.ItemAgentPath},
};
const strings={
  [Position.Type]:'type',[Position.PayloadType]:'payloadType',[Position.Role]:'role',[Position.TurnId]:'turnId',
  [Position.ThreadId]:'eventThreadId',[Position.EventTurnId]:'eventTurnId',[Position.Timestamp]:'timestamp',
  [Position.CallId]:'callId',[Position.RetainedTurnId]:'retainedTurnId',
  [Position.ItemType]:'itemType',[Position.ItemId]:'itemId',[Position.ItemKind]:'itemKind',
  [Position.ItemAgentId]:'itemAgentId',[Position.ItemAgentPath]:'itemAgentPath',
} as const;
const isString=(position:Position):position is keyof typeof strings=>Object.hasOwn(strings,position);
const isScope=(position:Position)=>position===Position.ThreadId||position===Position.EventTurnId;


export class RolloutProjectionReader implements JsonProjection {
  private reader=new JsonObjectProjection(this);
  private result:RolloutProjection={};
  private seen=new Set<Position>();
  private ambiguous=new Set<Position>();
  private invalid=false;
  private raw?:string;
  private blockKind?:string;
  private url=false;
  private ambiguousImage=false;
  constructor(private readonly prompt=false){}

  push(bytes:Buffer):void{this.reader.push(bytes);}
  finish():RolloutProjection|undefined{
    if(this.invalid||!this.reader.finish())return;
    if(this.ambiguousImage)delete this.result.inputImage;
    return this.result;
  }
  clone():RolloutProjectionReader{
    const copy=new RolloutProjectionReader(this.prompt);
    copy.reader=this.reader.clone(copy);copy.result={...this.result};copy.seen=new Set(this.seen);copy.ambiguous=new Set(this.ambiguous);
    copy.invalid=this.invalid;copy.raw=this.raw;
    copy.blockKind=this.blockKind;copy.url=this.url;copy.ambiguousImage=this.ambiguousImage;return copy;
  }

  field(parent:Position,key:string|undefined):Position{
    if(parent===Position.Content&&key===undefined)return Position.Block;
    if(parent===Position.Images&&key===undefined)return Position.Image;
    if(parent===Position.Sources&&key===undefined)return Position.Source;
    if(this.prompt&&parent===Position.ContentItemKinds&&key===undefined)return Position.BlockKind;
    const table=this.ambiguous.has(parent)?undefined:fields[parent];
    const position=table&&key&&Object.hasOwn(table,key)?table[key]!:Position.Other;
    return position>=Position.Content&&!this.prompt?Position.Other:position;
  }
  start(position:Position,marker:string):boolean{

    if(position>=Position.Content){
      if(position===Position.SourceType||position===Position.BlockKind||position===Position.Author){
        this.raw='';return marker==='"';
      }
      if(position===Position.Sources&&marker!=='[')this.ambiguousImage=true;
      if(position===Position.Content&&(marker!=='['||this.seen.has(position)))this.ambiguousImage=true;
      if(position===Position.Content)this.seen.add(position);
      if(position===Position.Block){this.blockKind=undefined;this.url=false;}
      if(position===Position.BlockType)this.raw='';
      return marker==='"'&&(position===Position.ImageUrl||position===Position.Image||position===Position.BlockType);
    }
    if(this.seen.has(position)){
      if(position===Position.EventItem){
        this.ambiguous.add(position);
        delete this.result.itemType;delete this.result.itemId;delete this.result.itemKind;
        delete this.result.itemAgentId;delete this.result.itemAgentPath;
      }else if(position===Position.Retained||position===Position.RetainedId){
        this.ambiguous.add(position);delete this.result.retainedTurnId;
      }else if(position===Position.SampledSequence){
        this.ambiguous.add(position);delete this.result.sampledSequence;
      }else if(position===Position.HistorySequence){
        this.ambiguous.add(position);this.result.historySequence=null;
      }else if(position>=Position.Timestamp&&isString(position)){
        this.ambiguous.add(position);delete this.result[strings[position]];
      }else if(position!==Position.ContentItemKinds)this.invalid=true;
    }
    this.seen.add(position);
    if(position>=Position.Payload&&position<=Position.EventItem){
      if(marker!=='{'&&position<=Position.Metadata)this.invalid=true;
      return false;
    }
    if(this.ambiguous.has(position))return false;
    if(position===Position.ClientAuthored||position===Position.CompactionOutput){
      if(marker!=='t'&&marker!=='f')this.invalid=true;
      return true;
    }
    if(position===Position.SampledSequence||position===Position.HistorySequence)return marker>='0'&&marker<='9';
    if(position===Position.ContentItemKinds){this.result.hasContentItemKinds=true;return false;}
    if(isString(position)){
      const key=strings[position];
      if(key==='eventThreadId'||key==='eventTurnId')this.result[key]=null;
      if(marker==='"'){this.raw='';return true;}
      if(position<Position.Timestamp&&!isScope(position))this.invalid=true;
    }
    return false;
  }
  text(position:Position,raw:string):void{
    if(position===Position.ImageUrl){if(raw.length)this.url=true;return;}
    if(position===Position.Image){if(raw.length)this.result.inputImage=true;return;}
    if(this.raw!==undefined)this.raw=this.raw.length+raw.length<=256?this.raw+raw:undefined;
  }
  end(position:Position,value?:string):void{
    if(position===Position.SourceType||position===Position.BlockKind||position===Position.Author){
      if(!(position===Position.BlockKind?this.raw?.startsWith('user.'):this.raw==='user'))this.ambiguousImage=true;
      this.raw=undefined;return;
    }
    if(position===Position.BlockType){this.blockKind=this.raw;this.raw=undefined;return;}
    if(position===Position.Block&&this.url&&this.blockKind==='input_image')this.result.inputImage=true;
    if(this.ambiguous.has(position))return;
    if(position===Position.ClientAuthored)this.result.clientAuthored=value==='true';
    else if(position===Position.CompactionOutput)this.result.compactionOutput=value==='true';
    else if(position===Position.SampledSequence||position===Position.HistorySequence){
      const number=value&&/^\d+$/.test(value)&&Number.isSafeInteger(Number(value))?Number(value):undefined;

      if(position===Position.HistorySequence)this.result.historySequence=number??null;
      else if(number!==undefined)this.result.sampledSequence=number;
    }else if(isString(position)){
      const text=this.raw===undefined?undefined:decodeJsonText(this.raw);this.raw=undefined;
      if(text)this.result[strings[position]]=text;
      else if(position<Position.Timestamp&&!isScope(position))this.invalid=true;
    }
  }
}
