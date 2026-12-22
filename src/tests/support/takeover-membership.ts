import assert from 'node:assert/strict';
import type {Takeover} from '../../broker/recovery/takeover.js';
import type {Store} from '../../storage/store.js';


export function historicalMembership<T>(store:Store,id:string,acquire:()=>T):T{
  const key='takeover:'+id,lease=store.setting<Takeover>(key);
  if(!lease)return acquire();
  assert.equal(lease.peerId,id);
  assert.equal(lease.sessionId,store.peer(id).sessionId);
  assert.throws(acquire,{code:'foreground_active'});
  return store.transaction(()=>{
    store.setSetting(key,null);
    const value=acquire();
    store.setSetting(key,lease);
    return value;
  });
}
