import {randomUUID} from 'node:crypto';
import {aboveClaudeTurnFloor,claudeTerminal} from '../../shared/claude-turn.js';
import {runtimeStamp} from '../../storage/effect-scope.js';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';
import {memberEnabled} from '../member-control.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import {roomNoticeTurnKey} from './contracts.js';
import {memberConditionScope} from './member-conditions.js';
import {refreshHealth} from './refresh.js';
import type {TurnHealth} from './turn-health.js';

interface NoticeTurn {
  scope:string;turnId:string;open:boolean;edge?:string;
  seq?:number;
  recent?:string[];startedAt?:number;
}
type Event=
  |{kind:'start';startedAt?:number}
  |{kind:'end';reportAmbiguity?:true}
  |{kind:'continue';previous?:string}
  |{kind:'mod';health:TurnHealth};


export function learnRoomNoticeNative(store:Store,peer:Peer,before:Endpoint,after:Endpoint):void{
  const member=store.cooperationFor(peer.id);
  if(member?.kind!=='room')return;
  const key=roomNoticeTurnKey(peer.id),saved=store.setting<NoticeTurn>(key);
  const scope=(endpoint:Endpoint)=>runtimeStamp(memberConditionScope(store,peer,member,endpoint),endpoint.deliveryRevision);
  if(saved?.scope===scope(before))store.setSetting(key,{...saved,scope:scope(after)});
}


export function roomNoticeTurn(store:Store,peer:Peer,turnId:string,event:Event):'room'|'stale'|undefined{
  return refreshHealth(store,apply=>{
    const member=store.cooperationFor(peer.id);
    if(member?.kind!=='room')return;
    if(!turnId||!['root','fork'].includes(peer.kind))return 'room';
    const current=store.getPeer(peer.id);
    if(!current||current.sessionId!==peer.sessionId||!memberEnabled(store,current))return 'room';

    const endpoint=currentMemberEndpoint(store,current,event.kind==='end'&&event.reportAmbiguity?'report':'skip');
    if(!endpoint)return 'room';
    const scope=runtimeStamp(memberConditionScope(store,current,member,endpoint),endpoint.deliveryRevision);
    const key=roomNoticeTurnKey(peer.id),saved=store.setting<NoticeTurn>(key);
    const prior=saved?.scope===scope?saved:undefined;
    const start:NoticeTurn={scope,turnId,open:true,edge:saved?.edge};
    const save=(next:NoticeTurn)=>apply(()=>store.setSetting(key,next));
    const finish=()=>{
      if(prior?.open&&prior.turnId===turnId)save({...prior,open:false,edge:randomUUID()});
    };
    if(event.kind==='mod'){
      const h=event.health;
      if(h.source!=='native-mod'||!aboveClaudeTurnFloor(h,endpoint.claudeTurnFloor))return 'room';
      if(claudeTerminal(h)){
        if(prior?.seq===h.turnSeq)finish();
      }else if(!h.terminal&&h.state==='running'&&h.turnSeq! > (prior?.seq??0)){
        save({...start,seq:h.turnSeq});
      }
    }else if(event.kind==='end')finish();
    else if(event.kind==='continue'){

      if(prior?.open&&prior.turnId===event.previous)save({...prior,turnId});
    }else if(peer.host==='codex'){


      const at=event.startedAt!==undefined&&Number.isFinite(event.startedAt)&&event.startedAt>0?event.startedAt:undefined;
      if(prior?.turnId===turnId){
        if(!prior.open)return 'stale';
        if(at!==undefined&&at>(prior.startedAt??0))save({...prior,startedAt:at});
      }else{
        if(prior?.recent?.includes(turnId)||at!==undefined&&prior?.startedAt!==undefined&&at<prior.startedAt)return 'stale';
        const recent=prior?[...(prior.recent??[]),prior.turnId].slice(-64):[];
        save({...start,recent,startedAt:at??prior?.startedAt});
      }
    }else if(prior?.turnId!==turnId)save(start);
    return 'room';
  });
}
