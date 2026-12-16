import {pausedUpgrade,currentUpgradeRetry,upgradeNotice} from '../ipc/broker-upgrade-retry.js';
import {pendingBrokerRuntime} from '../install/runtime-install.js';
import {sameBrokerUpgrade as matches,type BrokerUpgradePending} from '../ipc/broker-upgrade.js';
import {enabledBrokerUpgradePending,scheduleBrokerUpgradeResume} from '../ipc/broker-upgrade-trigger.js';

export const UPGRADE_HOLD_MS=120_000;
type Phase='fresh'|'first'|'released'|'waiting'|'last'|'done'|'ended';
type Rooms={handoffReady(waiting?:Set<string>):boolean;nativeBusy?():boolean;drain(paused:boolean):void};


export function upgradeEvidence(home:string,servingBuildId?:string):BrokerUpgradePending|null|undefined{
  try{
    const pending=enabledBrokerUpgradePending(home);
    if(pending&&pending.buildId!==servingBuildId)return pendingBrokerRuntime(home,pending.buildId)?pending:null;
  }catch{return null;}
}
export function verifiedUpgrade(home:string,servingBuildId?:string){
  return upgradeEvidence(home,servingBuildId)??undefined;
}


export class UpgradeFence {
  private intent?:BrokerUpgradePending;
  private phase:Phase='fresh';
  private until=0;
  private timer?:NodeJS.Timeout;
  private resumeAt?:number;
  constructor(private home:string,private rooms:Rooms,private pending:()=>BrokerUpgradePending|null|undefined,
    private resume:()=>void=()=>scheduleBrokerUpgradeResume(home,id=>pendingBrokerRuntime(home,id),undefined,'patrol'),
    private now=()=>performance.now()){}

  get held(){return this.phase==='first'||this.phase==='last';}

  get activeHold(){return this.held&&this.now()<this.until?this.intent:undefined;}
  get since(){
    if(this.intent&&matches(this.intent,this.pending()??undefined))return this.intent.createdAt;
  }


  canPrepare(intent:BrokerUpgradePending):boolean{
    return !this.intent||!matches(this.intent,intent)||this.phase==='fresh'||this.mayWait()||this.rooms.handoffReady();
  }

  get notice(){
    if(this.home&&this.intent)return upgradeNotice(currentUpgradeRetry(this.home,this.intent));
  }


  defer(intent:BrokerUpgradePending):void{
    if(!this.intent||!matches(this.intent,intent)){
      this.release('fresh');
      this.intent=intent;
    }else if(this.held)this.release(this.phase==='last'?'done':'released');
    this.resumeAt??=this.now();
  }
  nativeIdle():void{
    if(this.resumeAt===undefined||this.now()<this.resumeAt||this.rooms.nativeBusy?.())return;
    const current=this.pending();
    if(current===null){this.resumeAt=this.now()+1000;return;}
    if(!this.intent||!matches(this.intent,current)){this.release('ended');return;}
    if(this.home&&pausedUpgrade(currentUpgradeRetry(this.home,this.intent))){
      this.resumeAt=undefined;
      this.release('done');
      return;
    }
    this.resumeAt=this.now()+30_000;
    this.resume();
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
    if(phase==='ended'||phase==='fresh'||phase==='done')this.resumeAt=undefined;
    clearTimeout(this.timer);
    if(active)this.rooms.drain(false);
  }


  private check(current=this.pending()):boolean{
    if(!this.intent||current!==null&&!matches(this.intent,current))this.release('ended');
    else if(this.held&&this.now()>=this.until)
      this.release(this.phase==='last'?'done':this.rooms.handoffReady()?'released':'waiting');
    return this.held;
  }
  mayWait(){return this.held&&(this.now()<this.until||this.check(this.intent));}


  beforePoll(sealing=false){
    if(!sealing&&this.rooms.nativeBusy?.())return;
    if(this.held)this.mayWait();
    if(!sealing&&this.resumeAt!==undefined&&(!this.held||this.rooms.handoffReady()))this.nativeIdle();
    if(this.held){
      if(!sealing&&this.resumeAt===undefined&&this.rooms.handoffReady()){
        this.resumeAt=this.now();
        this.nativeIdle();
      }
      return;
    }
    if(this.phase==='released'){
      if(!this.rooms.handoffReady())this.phase='waiting';
    }else if(this.phase==='waiting'&&this.rooms.handoffReady()){
      const current=this.pending();
      if(current===null)return;
      this.check(current);
      if(this.phase!=='waiting')return;
      this.arm('last');

      if(!sealing&&this.resumeAt===undefined){
        this.resumeAt=this.now();
        this.nativeIdle();
      }
    }
  }


  begin(intent:BrokerUpgradePending):boolean{
    if(!this.intent||!matches(this.intent,intent)||this.phase==='fresh'){
      if(!this.intent||!matches(this.intent,intent))this.release('fresh');
      this.intent=intent;
      this.arm('first');
    }else if(this.held)this.check(intent);
    else this.beforePoll(true);
    return this.held;
  }


  suspend(){clearTimeout(this.timer);}
  rollback(resumeNow=false){
    if(resumeNow&&this.intent&&this.phase!=='ended')this.resumeAt??=this.now()+30_000;
    if(!this.held)return;
    const current=this.pending();
    if(!this.check(current))return;
    if(current!==null&&(this.phase==='last'||resumeNow))this.release(this.phase==='last'?'done':'released');
    else this.schedule();
  }
  private schedule(){
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>{if(this.check())this.schedule();},Math.min(1000,Math.max(1,this.until-this.now()))).unref();
  }
}
