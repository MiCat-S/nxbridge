import {displayTimestamp} from './time.js';


export function degradedStages(rows:unknown){
  return Array.isArray(rows)?rows.filter(row=>row.degraded!==false):[];
}

const labels:Record<string,[string,string,string,string]>={
  pump:['message pump','消息投递','new messages may be delayed','新消息可能晚到'],
  room_receipts:['delivery receipts','送达确认','delivery evidence may lag','已送达的消息可能暂时显示未确认'],
  reconcile:['state reconciliation','状态核对','status may lag','状态显示可能滞后'],
  member_recovery:['member recovery','成员自动恢复','a stopped member may restart later','停下的成员可能晚一些恢复'],
  question:['user questions','用户提问','questions may open late','提问可能晚一些弹出'],
  status:['status','状态查询','status may be stale','状态可能不是最新'],
  notice_conditions:['notices','提醒','notices may be late','提醒可能晚到'],
  wake_completion:['wake tracking','唤醒跟踪','wakes may lag','唤醒可能延迟'],
  timer_pending:['timers','定时任务','timed actions may run late','定时操作可能延后'],
  retention:['cleanup','旧记录清理','',''],
};


export function stageDiagnosis(rows:readonly {stage:string;count?:number;retryAt?:number|string;firstAt?:number}[]){
  const seen=new Set<string>(),zh:string[]=[],en:string[]=[];
  for(const row of rows){
    const prefix=row.stage?.split(':')[0]??'';
    const key=prefix==='turn_end_completion'?'wake_completion':Object.keys(labels).find(name=>prefix===name||prefix.startsWith(name+'_'))??'other';
    if(seen.has(key))continue;
    seen.add(key);
    const [label,title,effect,impact]=labels[key]??['internal processing','内部处理','',''];
    const since=row.firstAt?' since '+displayTimestamp(row.firstAt):'';
    const retry=typeof row.retryAt==='number'&&row.retryAt>Date.now()?' after '+displayTimestamp(row.retryAt):'';
    en.push(label+' failing'+since+(row.count?' ('+row.count+' times)':'')+'. nxbridge retries'+retry+'.'+(effect?' '+effect+'.':''));
    zh.push(title+'出错了'+(row.firstAt?'（从 '+displayTimestamp(row.firstAt)+' 起）':'')+'，会自动重试'+(impact?'，'+impact:''));
    if(seen.size>=5)break;
  }
  return{en:'nxbridge coordinator degraded. '+en.join(' '),zh:'nxbridge 后台服务的'+zh.join('。')+'。'};
}
