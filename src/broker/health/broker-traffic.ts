import {rolloutCacheUsage} from '../../hosts/codex/codex-rollout.js';

type Operation='hook'|'mod_status'|'mod_monitor'|'monitor'|'heartbeat'|'status'|'model_status'|'hint'|'send'|'receive'|'read';
type Counts=Partial<Record<Operation,number>>;


export class BrokerTraffic {
  private readonly since=Date.now();
  private readonly totals:Counts={};
  private readonly members=new Map<string,Counts>();
  private evictions=0;
  patrols=0;
  targeted=0;

  record(peerId:string,operation:Operation):void{
    this.totals[operation]=(this.totals[operation]??0)+1;
    const counts=this.members.get(peerId)??{};
    counts[operation]=(counts[operation]??0)+1;
    this.members.delete(peerId);
    this.members.set(peerId,counts);
    if(this.members.size>256){
      this.members.delete(this.members.keys().next().value!);
      this.evictions++;
    }
  }

  snapshot(){
    return{since:this.since,at:Date.now(),patrols:this.patrols,targeted:this.targeted,totals:{...this.totals},
      members:Array.from(this.members,([peerId,counts])=>({peerId,counts:{...counts}})),
      evictions:this.evictions,rolloutCache:rolloutCacheUsage(),memoryBytes:process.memoryUsage()};
  }
}
