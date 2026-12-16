import {decodeJsonText,JsonObjectProjection,type JsonProjection} from '../../shared/json-object-projection.js';


export const HISTORY_LINE_BYTES=2*1024*1024;
export const HISTORY_IMAGE_BYTES=8*1024*1024+256*1024;

export interface ImageOutputRecord {
  timestamp?:string;
  metadata:{history_sequence?:number;compaction_output?:boolean;client_authored?:boolean};
  payload:{type:'function_call_output';call_id:string;id?:string;name?:string;namespace?:string;
    output:{type:'input_text'|'text';text:string}[]};
}

enum Pos { Skip,Root,Type,Timestamp,Meta,Sequence,Compacted,Authored,Payload,Kind,Call,Id,Name,Namespace,
  Output,Block,BlockType,Text,Url,File }
const fields:Partial<Record<Pos,Record<string,Pos>>>={
  [Pos.Root]:{type:Pos.Type,timestamp:Pos.Timestamp,metadata:Pos.Meta,payload:Pos.Payload},
  [Pos.Meta]:{history_sequence:Pos.Sequence,compaction_output:Pos.Compacted,client_authored:Pos.Authored},
  [Pos.Payload]:{type:Pos.Kind,call_id:Pos.Call,id:Pos.Id,name:Pos.Name,namespace:Pos.Namespace,output:Pos.Output},
  [Pos.Block]:{type:Pos.BlockType,text:Pos.Text,image_url:Pos.Url,file_id:Pos.File},
};


class ImageOutputProjection implements JsonProjection {
  private reader=new JsonObjectProjection(this);
  private result:ImageOutputRecord={metadata:{},payload:{type:'function_call_output',call_id:'',output:[]}};
  private seen=new Set<Pos>();
  private invalid=false;
  private bytes=0;
  private images=0;
  private raw='';
  private kind?:string;
  private textBlock?:string;
  private urlPrefix?:string;
  private encoded=0;
  private padding=0;

  get retainedBytes():number{return 2*(this.bytes-this.images)+this.result.payload.output.length*64;}
  clone():ImageOutputProjection{
    const copy=Object.assign(new ImageOutputProjection(),this);
    copy.reader=this.reader.clone(copy);copy.seen=new Set(this.seen);
    const {metadata,payload}=this.result;
    copy.result={...this.result,metadata:{...metadata},payload:{...payload,output:[...payload.output]}};
    return copy;
  }
  push(bytes:Buffer):void{
    if(this.invalid)return;
    this.bytes+=bytes.length;
    if(this.bytes>HISTORY_IMAGE_BYTES){this.invalid=true;return;}
    this.reader.push(bytes);
    if(this.bytes-this.images>HISTORY_LINE_BYTES)this.invalid=true;
  }
  finish():ImageOutputRecord|undefined{
    if(!this.invalid&&this.images&&this.reader.finish()&&this.seen.has(Pos.Type)&&this.seen.has(Pos.Kind)
      &&this.result.payload.call_id)return this.result;
  }
  field(parent:Pos,key:string|undefined):Pos{
    if(this.invalid)return Pos.Skip;
    if(parent===Pos.Output)return Pos.Block;
    const table=fields[parent];
    return table&&key&&Object.hasOwn(table,key)?table[key]!:Pos.Skip;
  }
  start(position:Pos,marker:string):boolean{
    if(position===Pos.Block){
      if(marker!=='{')this.invalid=true;
      this.kind=this.textBlock=undefined;
      this.seen.delete(Pos.BlockType);this.seen.delete(Pos.Text);this.seen.delete(Pos.Url);this.seen.delete(Pos.File);
      return false;
    }
    if(this.seen.has(position))this.invalid=true;
    this.seen.add(position);
    if(position===Pos.Meta||position===Pos.Payload||position===Pos.Output){
      if(marker!==(position===Pos.Output?'[':'{'))this.invalid=true;
      return false;
    }
    if(position===Pos.Sequence||position===Pos.Compacted||position===Pos.Authored)return true;
    if(marker!=='"')this.invalid=true;
    if(position===Pos.Url){this.urlPrefix='';this.encoded=this.padding=0;}
    this.raw='';
    return !this.invalid;
  }
  text(position:Pos,raw:string):void{
    if(this.invalid)return;
    if(position!==Pos.Url){
      if(position!==Pos.Text&&this.raw.length+raw.length>256)this.invalid=true;
      else this.raw+=raw;
      return;
    }

    this.images+=raw.length;
    let data=raw.startsWith('\\')?decodeJsonText(raw):raw;
    if(this.urlPrefix!==undefined){
      const value=this.urlPrefix+data,comma=value.indexOf(',');
      if(comma<0){if(value.length>40)this.invalid=true;else this.urlPrefix=value;return;}
      if(!/^data:image\/(?:png|jpeg|webp|gif);base64$/i.test(value.slice(0,comma))){this.invalid=true;return;}
      this.urlPrefix=undefined;data=value.slice(comma+1);
    }
    const pad=data.indexOf('=');
    if(this.padding&&pad!==0)this.invalid=true;
    if(pad>=0){
      const count=data.length-pad;
      this.padding+=count;
      if(this.padding>2||data.slice(pad)!=='='.repeat(count))this.invalid=true;
    }
    const body=pad<0?data:data.slice(0,pad);
    if(/[^A-Za-z0-9+/]/.test(body))this.invalid=true;
    this.encoded+=data.length;
  }
  end(position:Pos,value?:string):void{
    if(this.invalid||position===Pos.Meta||position===Pos.Payload||position===Pos.Output)return;
    const {metadata,payload}=this.result;
    if(position===Pos.Block){
      if(this.kind==='input_image'){
        if(this.seen.has(Pos.Url)===this.seen.has(Pos.File)||this.textBlock!==undefined)this.invalid=true;
      }else if((this.kind==='input_text'||this.kind==='text')&&this.textBlock!==undefined&&!this.seen.has(Pos.Url)&&!this.seen.has(Pos.File))
        payload.output.push({type:this.kind,text:this.textBlock});
      else this.invalid=true;
      return;
    }
    if(position===Pos.Url){
      if(this.urlPrefix!==undefined||!this.encoded||this.encoded%4!==0)this.invalid=true;
      return;
    }
    if(position===Pos.Sequence){
      if(value&&/^\d+$/.test(value)&&Number.isSafeInteger(Number(value)))metadata.history_sequence=Number(value);
      else this.invalid=true;
      return;
    }
    if(position===Pos.Compacted||position===Pos.Authored){
      if(value!=='true'&&value!=='false')this.invalid=true;
      else metadata[position===Pos.Compacted?'compaction_output':'client_authored']=value==='true';
      return;
    }
    const text=decodeJsonText(this.raw);this.raw='';
    switch(position){
      case Pos.Type:this.invalid=text!=='response_item';break;
      case Pos.Kind:this.invalid=text!=='function_call_output';break;
      case Pos.Timestamp:this.result.timestamp=text;break;
      case Pos.Call:payload.call_id=text;break;
      case Pos.Id:payload.id=text;break;
      case Pos.Name:payload.name=text;break;
      case Pos.Namespace:payload.namespace=text;break;
      case Pos.BlockType:this.kind=text;break;
      case Pos.Text:this.textBlock=text;break;
      case Pos.File:if(!text)this.invalid=true;break;
    }
  }
}

export const imageOutputProjection=()=>new ImageOutputProjection();
