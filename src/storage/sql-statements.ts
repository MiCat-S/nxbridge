import {embeddedSource} from "../shared/embedded-source.js";
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { BridgeError } from '../shared/errors.js';

type Rows=ReturnType<StatementSync['get']>|ReturnType<StatementSync['all']>;
interface Observation {changes?:number;rows:Map<string,Rows>}
const statements=new WeakMap<DatabaseSync,{cache:Map<string,StatementSync>;transaction:boolean;observation?:Observation}>();

const MAX_STATEMENTS=256;
function connectionState(db:DatabaseSync){
  let state=statements.get(db);
  if(!state){state={cache:new Map(),transaction:false};statements.set(db,state);}
  return state;
}

export function assertSqliteTransaction(db:DatabaseSync):void{
  if(!db.isTransaction)throw new BridgeError('storage_transaction_rolled_back','SQLite 已回滚当前事务。');
}


export function requireSqliteTransaction(db:DatabaseSync,transaction:boolean):void{
  const state=connectionState(db);
  state.transaction=transaction;
  state.observation?.rows.clear();
}


export function withSqliteObservation<T>(db:DatabaseSync,work:()=>T):T{
  const state=connectionState(db);
  if(state.observation)return work();
  state.observation={rows:new Map()};
  try{return work();}finally{state.observation=undefined;}
}


export function observedRows<T extends Rows>(db:DatabaseSync,key:string,read:()=>T):T{
  const scope=connectionState(db).observation;
  if(!scope)return read();
  if(scope.changes===undefined||scope.rows.has(key)){

    const change=statement(db,'SELECT total_changes() AS n WHERE total_changes()<>?').get(scope.changes??-1);
    if(!change)return scope.rows.get(key) as T;
    scope.changes=change.n as number;
    scope.rows.clear();
  }
  const rows=read();
  scope.rows.set(key,rows);
  return rows;
}


export function statement(db:DatabaseSync,sql:string):StatementSync{
  const {cache,transaction}=connectionState(db);if(transaction)assertSqliteTransaction(db);
  const known=cache.get(sql);if(known)return known;
  const prepared=db.prepare(sql);
  if(cache.size>=MAX_STATEMENTS)cache.delete(cache.keys().next().value!);
  cache.set(sql,prepared);return prepared;
}


export function rollbackSqlite(db:DatabaseSync,savepoint?:string):void{

  if(savepoint)connectionState(db).observation?.rows.clear();
  if(!db.isOpen||!db.isTransaction)return;
  try{
    if(savepoint){db.exec('ROLLBACK TO '+savepoint);db.exec('RELEASE '+savepoint);}
    else db.exec(                          embeddedSource("sql", `ROLLBACK`));
  }catch{                              }
}
