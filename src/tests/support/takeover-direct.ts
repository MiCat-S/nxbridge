import type {Takeover,Takeovers} from '../../broker/recovery/takeover.js';
import {newTakeoverWindow,type WindowProcess} from '../../hosts/takeover-window.js';
import type {Store} from '../../storage/store.js';


export function claimDirectWindow(store:Store,leases:Takeovers,lease:Takeover,foreground:WindowProcess):void{
  leases.claim(lease.peerId,lease.id,foreground);
  const current=leases.get(lease.peerId)!;
  const window={...newTakeoverWindow('legacy'),entry:foreground,mode:'direct' as const};
  store.setSetting('takeover:'+lease.peerId,{...current,window,verifiedNative:foreground});
}
