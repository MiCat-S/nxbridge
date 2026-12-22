import {randomUUID} from 'node:crypto';
import type {WakeBudget} from '../hosts/codex/codex-wake.js';

export interface BatchItem {batch?:string;notified?:boolean;offered?:boolean;exhausted?:true}
interface Batch {id:string;retry?:WakeBudget}
export interface ChildBatches {
  scope:string;pending:BatchItem[];

  batchId?:string;batches?:Batch[];exhaustedBatchId?:string;exhaustedUnverified?:true;
  retry?:WakeBudget;
}
export const due=(item:BatchItem)=>!item.notified&&!item.exhausted;

export function selectBatch(value:ChildBatches,candidates:BatchItem[]):Batch|undefined{
  if(!candidates.length)return;
  const ready=new Set(candidates.map(item=>item.batch));

  return value.batches?.find(batch=>ready.has(batch.id))??
    (value.batchId&&ready.has(undefined)?{id:value.batchId}:undefined);
}

export function freezeBatch(value:ChildBatches,id:string,candidates:BatchItem[]):void{
  if(value.batchId!==id)return;
  for(const item of candidates)if(!item.batch)item.batch=id;
  (value.batches??=[]).push({id});
  delete value.batchId;
}

export function pruneBatches(value:ChildBatches,submitting?:string):void{
  const pending=new Set(value.pending.filter(item=>due(item)||submitting&&item.batch===submitting&&!item.offered).map(item=>item.batch));
  if(pending.has(undefined))value.batchId??=randomUUID();
  else delete value.batchId;
  if(value.batches)value.batches=value.batches.filter(batch=>pending.has(batch.id));
}


export function restoreBatches<T extends ChildBatches>(value:T):T{
  const id=value.batchId;
  if(id&&id===value.exhaustedBatchId){
    for(const item of value.pending)if(due(item)){item.batch=id;item.exhausted=true;}
    delete value.batchId;
  }else if(id&&value.retry?.anchor===id){
    freezeBatch(value,id,value.pending.filter(due));
    rememberBudget(value,value.retry);
  }
  delete value.retry;
  return value;
}


export function rememberBudget(value:ChildBatches,retry:WakeBudget,partial=false):boolean{
  if(retry.scope!==value.scope)return false;
  const batch=value.batches?.find(item=>item.id===retry.anchor);
  if(!batch)return false;
  const {scope,anchor,attempts,at}=retry;

  const notSubmitted=batch.retry?.attempts===attempts?batch.retry.notSubmitted:
    partial?attempts===1||batch.retry?.notSubmitted:retry.notSubmitted;
  if(retry.exhausted){
    for(const item of value.pending)if(item.batch===batch.id&&due(item))item.exhausted=true;
    value.exhaustedBatchId=batch.id;
    if(!notSubmitted)value.exhaustedUnverified=true;
  }else{
    if(batch.retry&&batch.retry.attempts>=retry.attempts)return false;
    batch.retry={scope,anchor,attempts,at,...(notSubmitted?{notSubmitted:true}:{})};
  }
  return true;
}
