import {randomUUID} from 'node:crypto';
import {BridgeError} from '../../shared/errors.js';
import type {Endpoint,Peer} from '../../types.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import type {NativeOwnership} from '../../process/owned-native.js';
import type {FormationActivation} from '../rooms/formation-activation.js';
import type {OwnedClaudePolicy} from './claude-launch-policy.js';

export type IdleHold=Exclude<NonNullable<NonNullable<NonNullable<Peer['launchFailure']>['claude']>['recovery']>,'eligible'>;
export interface IdleScope {
  policy:OwnedClaudePolicy;
  membership:CooperationMembership;
  activation?:FormationActivation;
  endpoint:Endpoint;
  empty:boolean;
  scope:string;
}
export interface IdleCandidate extends IdleScope {
  owner:NativeOwnership;
  evidence:string;
}
export const idleIncident=(policy:OwnedClaudePolicy)=>'idle:'+policy.reservation;
export const idleChanged=()=>new BridgeError('incident_changed','会话、启动设置或空闲状态已经改变。请重新查看恢复预览。');


export class ClaudeIdleOffers {
  private rows=new Map<string,{until:number;revision:string;hold?:IdleHold;scope?:string;evidence?:string}>();
  private pending=new Map<string,Promise<void>>();
  get(id:string){
    const row=this.rows.get(id);
    if(row&&row.until>performance.now())return row;
    this.rows.delete(id);
  }
  forget(id:string){this.rows.delete(id);}
  async inspect(id:string,read:()=>IdleCandidate|IdleHold,probe:(candidate:IdleCandidate)=>Promise<void>):Promise<void>{
    const active=this.pending.get(id);
    if(active)return active;
    const work=(async()=>{
      const before=read();
      let hold:IdleHold|undefined,evidence:string|undefined;
      if(typeof before==='string')hold=before;
      else{
        try{
          await probe(before);
          const after=read();
          if(typeof after==='string')hold=after;
          else if(after.evidence===before.evidence)evidence=before.evidence;
          else hold='unverified';
        }catch(error){
          const code=(error as BridgeError).code;
          hold=code==='session_not_found'?'history':code==='runtime_workload_active'?'busy':
            code==='claude_bypass_disabled'||code==='claude_bypass_consent_required'?'permission':'unverified';
        }
      }
      const prior=this.get(id);
      const revision=prior&&evidence&&prior.evidence===evidence?prior.revision:randomUUID();
      const scope=typeof before!=='string'?before.scope:undefined;
      this.rows.set(id,{until:performance.now()+60_000,revision,hold,scope,evidence});
    })().finally(()=>this.pending.delete(id));
    this.pending.set(id,work);
    return work;
  }
}
