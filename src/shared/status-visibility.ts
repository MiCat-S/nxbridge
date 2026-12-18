
export const QUIET_MS=5*60*1000;
export function statusAge(elapsed:number){
  const minutes=Math.max(0,Math.floor(elapsed/60000));
  const [size,unit,zh,en]=minutes>=2880?[1440,'day','天','d'] as const:minutes>=60?[60,'hour','小时','h'] as const:[1,'minute','分钟','min'] as const;
  const amount=Math.floor(minutes/size);
  return {minutes,unit,amount,zh:amount+' '+zh,en:amount+' '+en};
}
export interface StatusVisibility {quiet?:boolean;since?:number}
export interface AutomaticStatusTiming {since?:number;until?:number;hasTimeText?:boolean;quietWithoutSince?:boolean;threshold?:number}

const timestamp=(value:number|undefined):value is number=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<Number.MAX_SAFE_INTEGER;


export function applyStatusVisibility<T extends StatusVisibility&{zh:string;en:string}>(problem:T,timing:AutomaticStatusTiming,now:number):T&StatusVisibility{
  if(!timestamp(timing.since))return timing.quietWithoutSince?{...problem,quiet:true}:problem;
  const since=timing.since,elapsed=Math.max(0,now-since),hasEnd=timestamp(timing.until);
  const threshold=timing.threshold??QUIET_MS;
  const quiet=elapsed<threshold&&!(hasEnd&&timing.until!-now>=threshold);
  const result={...problem,quiet,since};
  if(!quiet&&!hasEnd&&!timing.hasTimeText&&elapsed>=threshold){
    const age=statusAge(elapsed);
    result.zh=result.zh.replace(/。$/,'')+`（已持续 ${age.zh}）。`;
    result.en+=` (ongoing for ${age.en})`;
  }
  return result;
}

export interface RetirementObservation {state?:string;processes?:readonly {pid:number;state?:string}[]}

export function liveRetirementPids(row:RetirementObservation):number[]{
  const processes=row.processes??[],legacyAlive=row.state==='alive'&&!processes.some(item=>item?.state);
  return processes.filter(item=>legacyAlive||item?.state==='alive').map(item=>item?.pid).filter(Number.isSafeInteger);
}

export const visibleStatusProblems=<T extends StatusVisibility&{zh:string;en:string}>(problems:readonly T[]):T[]=>problems.filter(problem=>problem?.quiet!==true);
export const statusProblemModelText=(problem:StatusVisibility&{en:string}):string=>
  problem.en+(problem.quiet?' (auto; don\'t relay to user)':'');
