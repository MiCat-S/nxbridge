import path from 'node:path';
import type {AgyHostOps,AgyMemberScope,AgyTranscriptRoot} from '../../hosts/agy/contracts.js';
import {pinAgyTranscriptRoot,refreshPinnedTranscriptRoot,resolveSafeAgyTranscriptPath} from '../../hosts/agy/hook-bundle.js';
import {AgyRuntimeRecords,decodeTranscriptRoot} from '../../hosts/agy/runtime-record.js';
import {sameDirectory} from '../../shared/files.js';
import {effectEndpoint,memberStamp} from '../../storage/effect-scope.js';
import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import {currentMemberEndpoint} from './member-facts.js';

export interface AgyReceiptSource {
  file:string;
  root?:AgyTranscriptRoot;
  activePromptIds?:ReadonlySet<string>;
  origin?:'live'|'disk'|'endpoint';
  current?():boolean;
}


export function agyReceiptWindow(store:Store,peer:Peer):string{
  const binding=store.bindings.current(peer.id),ep=effectEndpoint(store,peer,binding);
  return JSON.stringify([memberStamp(peer,store.cooperationFor(peer.id),binding,ep??undefined),
    peer.state==='offline',binding?.host,binding?.sessionId,binding?.transitioning,binding?.configHome,binding?.pid,binding?.procStart,
    ep===null,ep?.pendingContext,ep?.mode,ep?.deliveryRevision,ep?.configHome,ep?.nativeSession?.transcriptPath]);
}

export const agyTranscriptFile=(root:AgyTranscriptRoot,sid:string)=>
  path.join(root.rawRoot,'brain',sid,'.system_generated','logs','transcript.jsonl');


export function storedAgyTranscript(store:Store,peer:Peer,scope:AgyMemberScope,adapter:AgyHostOps,
  home:string|undefined,noLive:()=>boolean):AgyReceiptSource|undefined{
  const sid=peer.sessionId;
  if(!sid)return;
  const records=home?new AgyRuntimeRecords(home):undefined;
  const version=()=>records?records.stamp(scope):adapter.openingGeneration?.(scope);
  const stamp=version(),record=records?.get(scope);
  const current=()=>noLive()&&version()===stamp;
  const sessionId=records?record?.sessionId:adapter.ownedSession(scope);
  if(record||stamp||sessionId){
    if(sessionId!==sid)return;
    const pinned=decodeTranscriptRoot(record?.transcriptRoot);
    if(record?.transcriptRoot&&!pinned)return;
    const root=pinned?refreshPinnedTranscriptRoot(pinned):adapter.ownedTranscriptRoot?.(scope);
    if(root){
      const file=agyTranscriptFile(root,sid);
      if(resolveSafeAgyTranscriptPath(file,sid,root))return{origin:'disk',file,root,current};
    }
    return;
  }
  const ep=currentMemberEndpoint(store,peer),binding=store.bindings.current(peer.id);
  const file=ep?.nativeSession?.transcriptPath;
  if(ep?.mode!=='agy-foreground'||!ep.configHome||!file||!binding?.active||binding.host!=='agy'||
    !sameDirectory(binding.configHome,ep.configHome))return;
  const root=pinAgyTranscriptRoot(ep.configHome);
  if(resolveSafeAgyTranscriptPath(file,sid,root))return{origin:'endpoint',file,root,current};
}
