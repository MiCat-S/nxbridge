import {randomInt,randomUUID} from 'node:crypto';
import {inspectAgyHost} from '../../hosts/agy/launch.js';
import type {Questions} from '../../integration/mcp/questions.js';
import {formationStateText} from '../../integration/room-formation-view.js';
import {agyPickupStep} from '../../hosts/agy/pickup-receipt.js';
import {BridgeError} from '../../shared/errors.js';
import type {Store} from '../../storage/store.js';
import type {Actor,BridgeConfig,Peer} from '../../types.js';
import {requireMemberEnabled} from '../member-control.js';
import type {AgyForegroundContext} from './agy-foreground.js';
import {answerTypedFormation,openTypedFormation,type TypedFormation} from './agy-typed-formation.js';
import type {RoomFormation} from './formation.js';
import {currentMemberEndpoint} from './member-facts.js';
import {currentUserMembership} from './native-user.js';

interface Item {
  question:string;header?:string;multiSelect?:boolean;isOther?:boolean;
  options?:readonly {label:string;description?:string;preview?:string}[];
}
interface LocalQuestion {kind:'question';id:string;lease:string;expiresAt:number;intro?:string}
type Request=LocalQuestion|TypedFormation;
interface Entry {
  actor:Actor;request:Request;code:string;
  display?:{marker:string;after:number;sole:boolean};
}
interface Queue {sessionId:string;epoch:string;entries:Entry[];terminationVersion?:string}
type Answer=number[]|string;
const key=(id:string)=>'agyTypedPrompts:'+id;
const stale='这组选项已经不需要了，不用回答。';
const mismatch='没能识别这个回答，请按上面的说明回复选项编号。';
const handled="The user's reply answered an nxbridge prompt. Already handled, do not act on it.";
const guidance='A user-only nxbridge prompt is visible. Do not repeat the options, give another numbered list, or submit an answer.';
const alphabet='abcdefghjkmnpqrstuvwxyz';
const code=()=>Array.from({length:4},()=>alphabet[randomInt(alphabet.length)]).join('');
const plain=(value:string)=>value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/[\\\x60*_{}\[\]()<>#+.!|~&-]/g,'\\$&');

function render(entry:Entry,items:readonly Item[],sole:boolean){
  const lines=entry.request.kind==='formation'?[plain(entry.request.title)]:[];
  if(entry.request.kind==='question'&&entry.request.intro)lines.push(plain(entry.request.intro));
  for(const [index,item] of items.entries()){
    lines.push((items.length>1?'第'+(index+1)+'题　':'')+(item.header?plain(item.header)+' · ':'')+plain(item.question));
    for(const [i,option]of (item.options??[]).entries())
      lines.push((i+1)+'．'+[option.label,option.description,option.preview].filter(Boolean).map(value=>plain(value!)).join(' · '));
  }
  const prefix='nxbridge '+entry.code+' ';
  if(sole&&items.every(item=>item.options?.length)){
    lines.push(items.length>1?'每题回复选项编号，题与题之间用逗号隔开，例如：'+items.map(item=>item.multiSelect?'1 2':'1').join('，'):
      items[0]!.multiSelect?'可以多选，编号之间用空格隔开，例如：1 2':'回复选项编号即可，例如：'+(items[0]!.options!.length>1?'2':'1'));
    lines.push('取消请回复：取消','如果直接回复没有生效，请改为回复：'+prefix+'你的答案（取消就回复 '+prefix+'取消）');
  }else{
    lines.push('请回复：'+prefix+'你的答案'+(items.length>1?'（每题一个答案，用逗号隔开）':''),'取消请回复：'+prefix+'取消');
  }
  if(items.some(item=>item.isOther))lines.push('想自己填写答案，请回复：'+prefix+'你的答案（答案只有数字时，在前面加 =，例如 '+prefix+'=3）'+
    (items.length>1?'文字中有逗号时，请用换行分题。':''));
  return lines.join('\n\n');
}

function parse(items:readonly Item[],body:string,coded:boolean):Answer[]|undefined{
  const parts=items.length===1?[body]:body.split(body.includes('\n')?/\r?\n/:/[,，;；]/);
  if(parts.length!==items.length)return;
  const answers:Answer[]=[];
  for(const [i,item]of items.entries()){
    const part=parts[i]!.trim();
    if(coded&&item.isOther&&(!item.options||!/^\d+(\s+\d+)*$/.test(part))){
      const text=part.replace(/^=/,'').trim();
      if(!text||text.length>262144)return;
      answers.push(text);
    }else{
      if(!item.options||!/^[1-9]\d*(\s+[1-9]\d*)*$/.test(part))return;
      const indices=part.split(/\s+/).map(n=>Number(n)-1);
      if(!item.multiSelect&&indices.length!==1||indices.some(n=>n>=item.options!.length)||new Set(indices).size!==indices.length)return;
      answers.push(indices);
    }
  }
  return answers;
}



const verifiedTuiVersions:ReadonlySet<string>=new Set();
export function supportsAgyPromptTermination(version:string,verified=verifiedTuiVersions){
  if(!verified.has(process.platform+':'+version))return false;
  const match=/^(?:[^\d]*\s)?v?(\d+)\.(\d+)\.(\d+)(?:\s.*)?$/i.exec(version.trim());
  if(!match)return false;
  const major=Number(match[1]),minor=Number(match[2]),patch=Number(match[3]);
  return major>1||major===1&&(minor>5||minor===5&&patch>=29);
}


export class AgyTypedPrompts {
  constructor(private store:Store,private questions:Questions,private formation:RoomFormation,
    private config:BridgeConfig,private home:string,private inspect=inspectAgyHost){}

  private queue(peer:Peer,actor:Actor):Queue{
    const endpoint=currentMemberEndpoint(this.store,peer);
    if(actor.host!=='agy'||actor.via||!actor.binding||actor.sessionId!==peer.sessionId||peer.host!=='agy'||
      peer.kind!=='root'||peer.owner!=='user'||endpoint?.mode!=='agy-foreground'||!endpoint.nativeSession?.interactive||
      endpoint.bindingEpoch!==actor.binding.epoch||this.store.resolve(actor)?.id!==peer.id)
      throw new BridgeError('agy_mcp_unverified','暂时无法确认这是你打开的 Gemini 窗口。');
    requireMemberEnabled(this.store,peer);
    const saved=this.store.setting<Queue>(key(peer.id));
    return saved?.sessionId===actor.sessionId&&saved.epoch===actor.binding.epoch?saved:
      {sessionId:actor.sessionId,epoch:actor.binding.epoch,entries:[]};
  }

  private save(peer:Peer,queue:Queue){
    if(queue.entries.length)this.store.setSetting(key(peer.id),queue);
    else this.store.deleteSetting(key(peer.id));
  }

  private add(peer:Peer,actor:Actor,request:Request){
    const queue=this.queue(peer,actor);
    const fresh=!queue.entries.length;
    let next=code();
    while(queue.entries.some(e=>e.code===next))next=code();
    queue.entries=queue.entries.filter(entry=>this.live(entry)&&
      !(request.kind==='formation'&&entry.request.kind==='formation'&&request.plan_id===entry.request.plan_id));
    queue.entries.push({actor,request,code:next});
    this.save(peer,queue);

    if(fresh&&verifiedTuiVersions.size)this.store.afterCommit('agy_prompt_version',()=>void this.inspect(this.config,this.home,peer.cwd).then(info=>{
      const current=this.store.setting<Queue>(key(peer.id));
      if(current?.epoch===queue.epoch&&current.sessionId===queue.sessionId&&info.state==='available'&&supportsAgyPromptTermination(info.version))
        this.store.setSetting(key(peer.id),{...current,terminationVersion:info.version});
    }).catch(()=>{}));
  }

  async plan(peer:Peer,actor:Actor,plan_id:string,version:number){
    const queue=this.queue(peer,actor);
    const existing=queue.entries.find(({request:r})=>r.kind==='formation'&&r.plan_id===plan_id&&r.version===version&&this.formation.formCurrent(actor,r));
    if(!existing){
      const request=await openTypedFormation(this.formation,actor,plan_id,version);
      if(!request)throw new BridgeError('formation_changed','组队选项已经改变。');
      this.add(peer,actor,request);
    }else if(existing.display&&actor.callId!==existing.actor.callId&&actor.turnId&&actor.turnId!==existing.actor.turnId){

      existing.actor=actor;
      delete existing.display;
      this.save(peer,queue);
    }
    return{status:'typed_pending'};
  }

  question(peer:Peer,actor:Actor,value:Record<string,unknown>){
    const {inline_form,...receipt}=value;
    const {lease,expires_at,question_intro}=inline_form as {lease:string;expires_at:number;question_intro?:string};
    this.add(peer,actor,{kind:'question',id:String(receipt.request_id),lease,expiresAt:expires_at,...(receipt.replaces_request_id?{intro:question_intro}:{})});
    return{...receipt,model_text:guidance+' Wait for the answer message.'};
  }

  private items({request}:Entry):readonly Item[]|undefined{
    if(request.kind==='formation')return request.items;
    try{
      const q=this.store.question(request.id);
      if(q.status==='awaiting_user'&&q.formLease===request.lease)return q.items;
    }catch(error){
      if(!(error instanceof BridgeError&&error.code==='question_missing'))throw error;
    }
  }

  private live(entry:Entry){
    const r=entry.request;
    return r.expiresAt>Date.now()&&(r.kind==='formation'?this.formation.formCurrent(entry.actor,r):!!this.items(entry));
  }

  private submit(peer:Peer,entry:Entry,answers?:Answer[]){
    const {request,actor}=entry;
    if(request.kind==='formation')return answerTypedFormation(this.formation,actor,request,answers as number[][]|undefined);
    const q=this.store.question(request.id);
    const content=answers&&Object.fromEntries(q.items.map((item,i)=>{
      const answer=answers[i]!;
      const values=typeof answer==='string'?[answer]:answer.map(n=>item.options![n]!.label);
      return[item.id,item.multiSelect?values:values[0]];
    }));
    this.questions.submitInline(peer,actor,{request_id:q.id,lease:request.lease,action:answers?'accept':'decline',content},
      origin=>!!currentUserMembership(this.store,origin,q.pairId),true);
    return answers?'done' as const:'cancelled' as const;
  }

  async hook(context:AgyForegroundContext):Promise<{marker:string;markdown:string;terminate?:boolean}|undefined>{
    const {peer,actor,input,explicitInput:reply}=context;
    if(input.event!=='PreInvocation'||!context.endpoint.nativeSession?.interactive||peer.owner!=='user')return;
    const queue=this.store.setting<Queue>(key(peer.id));
    if(!queue||queue.epoch!==actor.binding?.epoch||queue.sessionId!==actor.sessionId)return;
    const terminate=!!queue.terminationVersion&&supportsAgyPromptTermination(queue.terminationVersion);
    const confirm=(markdown:string)=>({marker:terminate?'':handled,markdown,...(terminate?{terminate:true}:{})});
    const text=reply?.text.trim()??'';
    const coded=/^nxbridge\s+([a-z]{4})\s+([\s\S]+)$/.exec(text);
    const entry=coded?queue.entries.find(e=>e.code===coded[1]):queue.entries.length===1?queue.entries[0]:undefined;
    const display=entry?.display;
    if(reply&&entry&&display&&reply.step>display.after&&(coded||display.sole&&reply.markers.includes(display.marker)&&
      (text==='取消'||/^\d[\d\s,，;；]*$/.test(text)))){
      const body=coded?.[2]??text,items=this.items(entry);
      const cancel=body==='取消';
      const answers=items&&!cancel?parse(items,body,!!coded):undefined;
      const expired=entry.request.expiresAt<=Date.now();
      if(!coded&&!cancel&&items?.some(item=>!item.options))return;
      if(items&&!expired&&!cancel&&!answers)return confirm(mismatch+' 请回复：nxbridge '+entry.code+' 你的答案');
      const remove=()=>{
        const current=this.store.setting<Queue>(key(peer.id));
        if(current?.epoch!==queue.epoch)return;
        current.entries=current.entries.filter(e=>e.code!==entry.code||e.display?.marker!==display.marker);
        this.save(peer,current);
      };
      if(!items||expired){remove();return confirm(stale);}
      try{
        this.queue(peer,actor);
        const result=await this.submit(peer,entry,answers);
        if(typeof result==='object'){
          this.add(peer,entry.actor,result);
          return this.show(peer,this.queue(peer,actor),reply.step,'之前的选项已过期，下面是最新的选项。');
        }
        remove();
        if(entry.request.kind==='question'&&result!=='stale'){

          return{marker:'This reply settled nxbridge question '+entry.request.id+
            '. Call receive_messages now for the structured result. Ignore the raw reply and use only the saved result.',
            markdown:result==='cancelled'?'已取消这次选择。':'已收到你的回答。'};
        }
        if(result==='done'&&entry.request.kind==='formation'){
          const state=this.formation.inspect(entry.actor,entry.request.plan_id);
          if(state.status==='queued')return confirm('已收到你的选择，稍后会自动开始组队。');
          if(state.status==='blocked'){
            const reason=state.status_text?.zh??formationStateText(state,'zh');
            return confirm('已记下你的选择，但组队暂时还不能开始'+(reason?'：'+plain(reason):'，原因可以在 nxbridge status 里看到。'));
          }
        }
        return confirm(result==='stale'?stale:result==='cancelled'?'已取消这次选择。':'已收到你的选择，开始组队。');
      }catch(error){
        if(error instanceof BridgeError){
          if(['obsolete_form','not_question_party','formation_changed','formation_expired','formation_lease_changed'].includes(error.code)||
            entry.request.expiresAt<=Date.now()){remove();return confirm(stale);}
          const reason=error.code==='agy_mcp_unverified'?'暂时无法确认这是你打开的 Gemini 窗口':error.message.replace(/。$/,'');
          if(!this.live(entry)){
            remove();return confirm(stale);
          }
          return confirm('这次回复没能处理：'+plain(reason)+'。选项仍然有效，可以再回复一次。请回复：nxbridge '+entry.code+' 你的答案');
        }
        throw error;
      }
    }
    return this.show(peer,queue,(input.initial_num_steps??0)-1,undefined,!!reply);
  }

  private show(peer:Peer,queue:Queue,after:number,notice?:string,humanBoundary=false){
    const lines=notice?[notice]:[];
    const terminate=notice&&queue.terminationVersion&&supportsAgyPromptTermination(queue.terminationVersion);
    const marker='nxbridge:prompt:'+randomUUID()+' '+(notice&&!terminate?handled+' ':'')+guidance;
    const count=queue.entries.length;
    queue.entries=queue.entries.filter(entry=>this.live(entry));
    const sole=queue.entries.length===1;
    queue.entries=queue.entries.filter(entry=>{
      if(entry.display)return true;

      if(entry.request.kind==='question'&&entry.request.intro&&!humanBoundary)return true;
      const items=this.items(entry);
      if(!items)return false;
      entry.display={marker,after:Math.max(after,agyPickupStep(entry.actor.callId)??0),sole};
      lines.push(render(entry,items,sole));
      return true;
    });
    if(lines.length||count!==queue.entries.length)this.save(peer,queue);
    if(lines.length)return{marker,markdown:lines.join('\n\n---\n\n'),...(terminate?{terminate:true}:{})};
  }
}
