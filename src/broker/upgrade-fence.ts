import {pendingBrokerRuntime} from '../install/runtime-install.js';
import type {BrokerUpgradePending} from '../ipc/broker-upgrade.js';
import {enabledBrokerUpgradePending,scheduleBrokerUpgradeResume} from '../ipc/broker-upgrade-trigger.js';

export const UPGRADE_HOLD_MS=120_000;
type Phase='fresh'|'first'|'released'|'waiting'|'last'|'done'|'ended';
type Rooms={handoffReady(waiting?:Set<string>):boolean;drain(paused:boolean):void};
const matches=(a:BrokerUpgradePending,b:BrokerUpgradePending|undefined)=>a.buildId===b?.buildId&&a.createdAt===b.createdAt;


export function verifiedUpgrade(home:string,servingBuildId?:string):BrokerUpgradePending|undefined{
  try{
    const pending=enabledBrokerUpgradePending(home);
    if(pending&&pending.buildId!==servingBuildId&&pendingBrokerRuntime(home,pending.buildId))return pending;
  }catch{                                }
  return;
}


export class UpgradeFence {
  private intent?:BrokerUpgradePending;
  private phase:Phase='fresh';
  private until=0;
  private timer?:NodeJS.Timeout;
  constructor(home:string,private rooms:Rooms,private pending:()=>BrokerUpgradePending|undefined,
    private resume=()=>scheduleBrokerUpgradeResume(home,id=>pendingBrokerRuntime(home,id)),
    private now=()=>performance.now()){}

  get held(){return this.phase==='first'||this.phase==='last';}
  get since(){
    if(this.intent&&this.phase!=='ended'&&matches(this.intent,this.pending()))return this.intent.createdAt;
  }

  private arm(phase:'first'|'last'){
    this.phase=phase;
    this.until=this.now()+UPGRADE_HOLD_MS;
    this.rooms.drain(true);
    this.schedule();
  }

  private release(phase:Phase){
    const active=this.held;
    this.phase=phase;
    clearTimeout(this.timer);
    if(active)this.rooms.drain(false);
  }


  private check(current=this.pending()):boolean{
    if(!this.intent||!matches(this.intent,current))this.release('ended');
    else if(this.held&&this.now()>=this.until)
      this.release(this.phase==='last'?'done':this.rooms.handoffReady()?'released':'waiting');
    return this.held;
  }
  mayWait(){return this.held&&(this.now()<this.until||this.check(this.intent));}


  beforePoll(sealing=false){
    if(this.held){this.mayWait();return;}
    if(this.phase==='released'){
      if(!this.rooms.handoffReady())this.phase='waiting';
    }else if(this.phase==='waiting'&&this.rooms.handoffReady()){
      this.check();
      if(this.phase!=='waiting')return;
      this.arm('last');

      if(!sealing)this.resume();
    }
  }


  begin(intent:BrokerUpgradePending):boolean{
    if(!this.intent||!matches(this.intent,intent)){
      this.release('fresh');
      this.intent=intent;
      this.arm('first');
    }else if(this.held)this.check(intent);
    else this.beforePoll(true);
    return this.held;
  }


  suspend(){clearTimeout(this.timer);}
  rollback(){
    if(this.phase==='last')this.release('done');
    else if(this.held&&this.check())this.schedule();
  }
  private schedule(){
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>{if(this.check())this.schedule();},Math.min(1000,Math.max(1,this.until-this.now()))).unref();
  }
}
