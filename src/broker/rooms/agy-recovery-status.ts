import {AgyHolderExitUnverified} from '../../hosts/agy/custody.js';
import {BridgeError} from '../../shared/errors.js';
import {exitWaitingStep,type RecoveryExit} from '../../shared/recovery-exit.js';


export type AgyRecoveryFailure='exit'|'process'|'connection'|'record'|'route'|'receipt';
export function agyRecoveryFailure(error:unknown):AgyRecoveryFailure{
  if(error instanceof AgyHolderExitUnverified)return 'exit';
  switch(error instanceof BridgeError?error.code:undefined){
    case 'agy_holder_registry_unverified':return 'process';
    case 'agy_holder_detached':case 'agy_disconnected':return 'connection';
    case 'agy_holder_fenced':case 'agy_holder_unverified':case 'agy_record_unverified':case 'agy_session_unverified':return 'record';
    case 'agy_room_changed':case 'agy_stale_route':return 'route';
    default:return 'receipt';
  }
}

const reasons:Record<AgyRecoveryFailure,{zh:string;en:string}>={
  exit:{zh:'无法确认 Gemini 的旧进程已结束',en:'Cannot confirm the previous Gemini process has exited.'},
  process:{zh:'暂时无法核实 Gemini 的后台进程',en:'Cannot verify the background Gemini process.'},
  connection:{zh:'暂时连不上 Gemini 的原会话',en:'Cannot reconnect to the original Gemini session.'},
  record:{zh:'暂时无法核实 Gemini 的会话记录',en:'Cannot verify the Gemini session records.'},
  route:{zh:'Gemini 的房间或会话信息已变化',en:'Gemini room or session details have changed.'},
  receipt:{zh:'暂时无法核对 Gemini 的处理结果',en:'Cannot verify the result from Gemini.'},
};

export function agyRecoveryText(failure:AgyRecoveryFailure,hasHolderPid:boolean,exit?:RecoveryExit){
  const cause=reasons[failure];
  if(!exit)return{
    zh:cause.zh+'，原会话的记录已保留，其他成员不受影响。nxbridge 会继续核对，不会重发原消息。',
    en:cause.en+' The original session records are kept. Other members are unaffected. nxbridge will keep checking without resending the original messages.',
  };
  let zh=cause.zh+'，这个成员先暂停，其他成员不受影响。';
  let en=cause.en+' This member is paused. Other members are unaffected.';
  if(failure==='exit'){
    zh+=hasHolderPid?'电脑下次重启后 nxbridge 会自动核验并恢复它。':'nxbridge 会继续核对，确认后自动恢复。';
    en+=hasHolderPid?' nxbridge will recheck and recover it automatically after the next reboot.':
      ' nxbridge will keep checking and recover it automatically once confirmed.';
  }else{
    zh+='如果不想再等，'+exitWaitingStep(exit);
    en+=' To stop waiting, '+exitWaitingStep(exit,false)+'.';
  }
  return{zh,en};
}
