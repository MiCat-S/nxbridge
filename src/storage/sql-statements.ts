import {embeddedSource} from "../shared/embedded-source.js";
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { BridgeError } from '../shared/errors.js';

type Rows=ReturnType<StatementSync['get']>|ReturnType<StatementSync['all']>;
interface Observation {
  rows:Map<string,Rows>;
  decoded:WeakMap<object,unknown>;
  version?:number;
  verifyVersion:boolean;
}
const statements=new WeakMap<DatabaseSync,{cache:Map<string,StatementSync>;transaction:boolean;observation?:Observation;retained?:Observation;tracked?:boolean}>();

const MAX_STATEMENTS=256;

const MAX_RETAINED_ROWS=8192;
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
  if(transaction&&state.observation)state.observation.verifyVersion=true;
}


export function trackObservedWrites(db:DatabaseSync,rooms:boolean):void{
  const state=connectionState(db);
  if(state.tracked)return;
  db.function('invalidate_observation',()=>{
    (state.observation??state.retained)?.rows.clear();
    return null;
  });

  db.function('invalidate_setting',key=>{
    (state.observation??state.retained)?.rows.delete('setting:'+key);
    return null;
  });
  db.exec(                          embeddedSource("sql", `
    CREATE TEMP TRIGGER observe_setting_insert AFTER INSERT ON main.settings BEGIN SELECT invalidate_setting(NEW.key); END;
    CREATE TEMP TRIGGER observe_setting_delete AFTER DELETE ON main.settings BEGIN SELECT invalidate_setting(OLD.key); END;
    CREATE TEMP TRIGGER observe_setting_update AFTER UPDATE ON main.settings BEGIN
      SELECT invalidate_setting(OLD.key);
      SELECT invalidate_setting(NEW.key) WHERE NEW.key<>OLD.key;
    END;`));
  const tables=['peers','endpoints','window_bindings','questions',...(rooms?['rooms','room_members']:['pairs'])];
  for(const table of tables)for(const op of ['INSERT','UPDATE','DELETE']){
    db.exec(`CREATE TEMP TRIGGER observe_${table}_${op} AFTER ${op} ON main.${table}
      BEGIN SELECT invalidate_observation(); END`);
  }
  state.tracked=true;
}


export function withSqliteObservation<T>(db:DatabaseSync,work:()=>T):T{
  const state=connectionState(db);
  if(state.observation)return work();
  const retain=state.tracked&&(state.transaction||!db.isTransaction);
  const scope:Observation=retain&&state.retained||{rows:new Map(),decoded:new WeakMap(),verifyVersion:true};
  state.retained=undefined;
  scope.verifyVersion=true;
  state.observation=scope;
  try{return work();}
  finally{
    state.observation=undefined;
    if(retain){
      if(scope.rows.size>MAX_RETAINED_ROWS){
        const keys=scope.rows.keys();
        while(scope.rows.size>MAX_RETAINED_ROWS)scope.rows.delete(keys.next().value!);
      }
      state.retained=scope;
    }
  }
}


export function observedRows<T extends Rows>(db:DatabaseSync,key:string,read:()=>T):T{
  const {observation:scope,transaction}=connectionState(db);
  if(!scope)return read();
  if(transaction)assertSqliteTransaction(db);
  if(scope.verifyVersion){
    const version=Number(statement(db,'PRAGMA data_version').get()!.data_version);
    if(version!==scope.version)scope.rows.clear();
    scope.version=version;scope.verifyVersion=false;
  }
  if(scope.rows.has(key))return scope.rows.get(key) as T;
  const rows=read();
  scope.rows.set(key,rows);
  return rows;
}


function copyJson<T>(value:T):T{
  if(!value||typeof value!=='object')return value;
  if(Array.isArray(value))return value.map(copyJson) as T;
  const result={...value};
  for(const key in result)if(typeof result[key]==='object')result[key]=copyJson(result[key]);
  return result;
}

export function observedJson<T>(db:DatabaseSync,row:object,raw:string):T{
  const cache=connectionState(db).observation?.decoded;

  if(!cache||raw.length>4096)return JSON.parse(raw) as T;
  let value=cache.get(row);
  if(value===undefined){value=JSON.parse(raw);cache.set(row,value);}
  return copyJson(value) as T;
}


export function statement(db:DatabaseSync,sql:string):StatementSync{
  const {cache,transaction}=connectionState(db);if(transaction)assertSqliteTransaction(db);
  const known=cache.get(sql);if(known)return known;
  const prepared=db.prepare(sql);
  if(cache.size>=MAX_STATEMENTS)cache.delete(cache.keys().next().value!);
  cache.set(sql,prepared);return prepared;
}


export function rollbackSqlite(db:DatabaseSync,savepoint?:string):void{

  const state=connectionState(db);
  (state.observation??state.retained)?.rows.clear();
  if(!db.isOpen||!db.isTransaction)return;
  try{
    if(savepoint){db.exec('ROLLBACK TO '+savepoint);db.exec('RELEASE '+savepoint);}
    else db.exec(                          embeddedSource("sql", `ROLLBACK`));
  }catch{                              }
}
