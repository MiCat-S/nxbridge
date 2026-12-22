import {sameDirectory} from '../../shared/files.js';
import {BridgeError,RuntimeRecoveryHold} from '../../shared/errors.js';
import {isNativeResumeObservation,nativeOwnershipForSession,nativeResumeUnsubmitted,priorBootIntent,type NativeOwnership} from '../../process/owned-native.js';
import {ownedGroupState,ownedProcessState} from '../../process/process-stop.js';
import {predatesLinuxBoot} from '../../process/owned-processes.js';
import {sameLiteralPath} from '../launch-profiles.js';
import type {ClaudeChildRecord} from './claude-child.js';

export const claudeModePending=()=>new RuntimeRecoveryHold('claude_mode_pending','正在核对原来的后台 Claude，已保留消息，暂不另开同一会话。');


export function nativeHandback(proof:NativeOwnership,sessionId?:string|null,worker?:ClaudeChildRecord):boolean{
  return proof.phase==='failed'&&isNativeResumeObservation(proof)&&!!proof.handle&&!!sessionId&&proof.sessionId===sessionId&&
    !proof.releasedToUser&&!proof.recoveryStop&&(!proof.submission||proof.submission.stage==='submitted'&&!proof.submission.reservation)&&
    (!worker||!!worker.configHome&&sameLiteralPath(proof.configHome,worker.configHome)&&
      (proof.configHomeExplicit===undefined||proof.configHomeExplicit===worker.configHomeExplicit));
}

export function assertSessionOwner(home:string,peerId:string,sessionId?:string|null):void{
  if(!sessionId)return;
  const proof=nativeOwnershipForSession(home,sessionId);
  if(proof&&proof.peerId!==peerId)throw claudeModePending();
}

export function assertWorkerMode(home:string,peerId:string,sessionId:string,native?:NativeOwnership,worker?:ClaudeChildRecord):void{
  assertSessionOwner(home,peerId,sessionId);
  if(native&&worker?.configHome&&(!sameLiteralPath(native.configHome,worker.configHome)||
    native.configHomeExplicit!==undefined&&native.configHomeExplicit!==worker.configHomeExplicit))
    throw new BridgeError('original_home_changed','恢复观察记录所在目录与托管 Claude 的启动目录不同，未启动托管 Claude。');
  if(native&&(!sameDirectory(native.home,home)||native.peerId!==peerId||native.sessionId!==sessionId||
    !nativeHandback(native,sessionId,worker)&&!nativeResumeUnsubmitted(native)&&!priorBootIntent(native)))throw claudeModePending();
}


export async function workerExited(child:ClaudeChildRecord):Promise<boolean>{
  if(predatesLinuxBoot(child.bootId))return true;
  if(!child.worker)return false;
  const states=await Promise.all([ownedGroupState(child.worker),
    ...[child.native,child.wrapper].flatMap(identity=>identity?[ownedProcessState(identity)]:[])]);
  return states.every(state=>state==='dead');
}


export function canResumeNatively(child:ClaudeChildRecord):boolean{
  return !child.workerStart&&!!child.configHome&&child.hasSession&&['stopped','released','failed'].includes(child.phase)&&
    !child.handoffId&&!child.foreground&&child.launchSourcePermission===undefined&&!Object.keys(child.modelProfile??{}).length;
}
