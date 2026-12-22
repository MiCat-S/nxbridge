import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {directoryKey} from '../shared/files.js';
import type {Peer,WindowIdentity} from '../types.js';
import {familyRange} from './settings.js';
import {statement} from './sql-statements.js';
import type {Store} from './store.js';

export const agentReferenceName=/^\/?[\w-]+(?:\/[\w-]+)*$/;
const root=(peer:Peer)=>!!peer.sessionId&&(peer.kind==='root'||peer.kind==='fork')&&!peer.rootBinding&&!peer.rootPeerId;

const scopeKey=(...identity:unknown[])=>createHash('sha256').update(JSON.stringify(identity)).digest('hex');
const sessionFamily=(peer:Pick<Peer,'host'|'sessionId'>,home:string)=>'ref:agent-session:'+scopeKey(peer.host,home,peer.sessionId);
type Entry={key:string;updated_at:number;rowid:number};
interface LegacyOwner {family:string;first:number;host:Peer['host']}


export class AgentReferences {
  constructor(private db:DatabaseSync,private store:Store,private windowKey:(identity:WindowIdentity)=>string){}

  private family(source:Peer|string):string|undefined{
    const peer=this.store.getPeer(typeof source==='string'?source:source.id);
    if(!peer||!root(peer)||typeof source!=='string'&&(peer.host!==source.host||peer.sessionId!==source.sessionId||!root(source)))return;
    const binding=this.store.bindings.current(peer.id);
    if(binding){
      if(!binding.active||binding.transitioning||binding.peerId!==peer.id||binding.host!==peer.host||
        binding.sessionId!==peer.sessionId||!binding.configHome||this.windowKey(binding)!==binding.key)return;
      return sessionFamily(peer,directoryKey(binding.configHome));
    }

    let origin:string|undefined,family:string|undefined;
    for(const endpoint of this.store.activeEndpoints(peer.id)){
      const native=endpoint.native??endpoint;
      if(endpoint.pendingContext||endpoint.bindingEpoch||!native.pid||!native.procStart||
        endpoint.managedSessionId&&endpoint.managedSessionId!==peer.sessionId)return;
      const generation=scopeKey(peer.host,peer.sessionId,native.pid,native.procStart);
      const next=endpoint.configHome?sessionFamily(peer,directoryKey(endpoint.configHome)):'ref:agent-local:'+peer.id+':'+generation;
      if(origin&&(origin!==generation||family!==next))return;
      origin=generation;family=next;
    }
    return family;
  }

  private entries(family:string):Entry[]{
    return statement(this.db,'SELECT key,updated_at,rowid FROM settings WHERE key>=? AND key<?').all(...familyRange(family)) as Entry[];
  }


  private legacyOwner(peer:Peer):LegacyOwner|undefined{
    if(!root(peer))return;
    const lineage=statement(this.db,'SELECT host,config_home,session_id,MIN(observed_at) AS first FROM session_lineage WHERE peer_id=? GROUP BY host,config_home,session_id').all(peer.id);
    const binding=this.store.bindings.current(peer.id);
    if(!lineage.length||binding&&(binding.peerId!==peer.id||binding.host!==peer.host||binding.sessionId!==peer.sessionId||
      !binding.configHome||binding.key!==this.windowKey(binding)))return;
    let home=binding&&directoryKey(binding.configHome),first=Infinity;
    for(const row of lineage){
      if(row.host!==peer.host||row.session_id!==peer.sessionId||!row.config_home)return;
      const current=directoryKey(String(row.config_home));
      if(home&&home!==current)return;
      home=current;first=Math.min(first,Number(row.first));
    }
    if(home)return{family:sessionFamily(peer,home),first,host:peer.host};
  }
  // Through 0.1.19 this fork keyed answers by [host, sessionId], without a home.
  private forkOwner(identity:string):LegacyOwner|undefined{
    const [host,sessionId]=JSON.parse(identity) as [Peer['host'],string];
    const rows=statement(this.db,'SELECT DISTINCT config_home FROM session_lineage WHERE host=? AND session_id=?').all(host,sessionId);
    const homes=new Set(rows.map(row=>directoryKey(String(row.config_home))));
    for(const peer of this.store.peersForSession(host,sessionId))if(root(peer)){
      for(const endpoint of this.store.endpoints(peer.id))
        if(!endpoint.bindingEpoch&&endpoint.configHome&&(!endpoint.managedSessionId||endpoint.managedSessionId===sessionId))
          homes.add(directoryKey(endpoint.configHome));
    }
    if(homes.size===1)return{family:sessionFamily({host,sessionId},[...homes][0]!),first:0,host};
  }
  private legacy(migrate:boolean){
    const grouped=new Map<string,Entry[]>(),owners=new Map<string,LegacyOwner|undefined>();
    for(const row of this.entries('ref:agent')){
      const split=row.key.lastIndexOf(':'),identity=row.key.slice('ref:agent:'.length,split),id=row.key.slice(split+1);
      if(!identity||!id)continue;
      const fork=identity.startsWith('["');
      if(!owners.has(identity)){
        if(fork)owners.set(identity,this.forkOwner(identity));
        else{
          const peer=this.store.getPeer(identity);
          if(!peer)continue;
          owners.set(identity,this.legacyOwner(peer));
        }
      }
      const owner=owners.get(identity);
      if(!owner&&fork)continue;
      if(!owner||row.updated_at<owner.first||!agentReferenceName.test(id)||!fork&&owner.host==='codex'&&id.includes('/')){
        if(migrate)this.store.deleteSetting(row.key);
        continue;
      }
      const target=owner.family+':'+id,rows=grouped.get(target)??[];
      rows.push(row);grouped.set(target,rows);
    }
    const unique=new Map<string,Entry>();
    for(const [target,rows] of grouped){

      if(rows.length===1&&!statement(this.db,'SELECT 1 FROM settings WHERE key>=? AND key<? LIMIT 1').get(...familyRange(target))){
        if(migrate)statement(this.db,'UPDATE settings SET key=? WHERE key=?').run(target+':',rows[0]!.key);
        else unique.set(target+':',rows[0]!);
      }else if(migrate)for(const row of rows)this.store.deleteSetting(row.key);
    }
    return unique;
  }
  migrateLegacy():void{this.legacy(true);}

  replace(peer:Peer,id:string,alias:string|undefined,text:string|undefined):boolean{
    return this.store.transaction(()=>{
      const family=this.family(peer);
      if(!family)return false;
      this.migrateLegacy();
      const child=family+':'+id;
      statement(this.db,'DELETE FROM settings WHERE key>=? AND key<?').run(...familyRange(child));
      if(text!==undefined)this.store.setSetting(child+':'+(alias??''),text);
      return true;
    });
  }

  keys(peer:Peer|string):ReadonlyMap<string,string|undefined>{
    const keys=new Map<string,string|undefined>(),family=this.family(peer);
    if(!family)return keys;
    const prefix=family+':',entries=this.entries(family).map(row=>({...row,name:row.key.slice(prefix.length)}));
    for(const [target,row] of this.legacy(false))if(target.startsWith(prefix))entries.push({...row,name:target.slice(prefix.length)});
    entries.sort((a,b)=>b.updated_at-a.updated_at||b.rowid-a.rowid);
    for(const row of entries){
      const [id,alias,...extra]=row.name.split(':');
      if(!id||!agentReferenceName.test(id)||alias===undefined||extra.length)continue;
      for(const name of alias&&alias!==id&&agentReferenceName.test(alias)?[id,alias]:[id])
        keys.set(name,keys.has(name)?undefined:row.key);
    }
    return keys;
  }
}
