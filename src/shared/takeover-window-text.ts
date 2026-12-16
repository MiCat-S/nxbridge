
export interface TakeoverWindowIdentity {opened_at:number;origin?:string;other_machine?:true}

export function takeoverWindowText(name:string,window:TakeoverWindowIdentity){
  const time=new Date(window.opened_at).toTimeString().slice(0,5);
  const {origin,other_machine}=window;
  const zh=origin?'（在 '+(other_machine?'另一台 '+origin+' 机器':origin)+'）':'';
  const en=origin?' on '+(other_machine?'another '+origin+' machine':origin):'';
  return{zh:'你 '+time+' 打开的 '+name+' 窗口'+zh,en:'the '+JSON.stringify(name)+' window opened at '+time+en};
}

export function closeWindowHint(name:string,window:TakeoverWindowIdentity){
  const text=takeoverWindowText(name,window);
  return{zh:'用完的话关掉'+text.zh+'，它退出后会自动重新核对。',en:'User may close '+text.en+' when done. Rechecks on exit.'};
}
