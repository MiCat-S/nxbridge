import type {OwnedIdentity} from '../../process/process-stop.js';
import {DeliveryError} from '../../shared/errors.js';
import type {
  AgyAcpHostIdentity,AgyCapabilities,AgyMemberScope,AgyNativeReplyReceipt,AgyPromptOrigin,AgyPromptReceipt,
} from './contracts.js';
import type {AgyContextUsage,AgyOption} from './protocol.js';


export class AgyHolderExitUnverified extends DeliveryError {
  constructor(){super('agy_holder_unverified','无法确认 Gemini 的旧进程已结束。',true);}
}

export interface AgyCustodyPrompt {
  id:number;
  origin?:AgyPromptOrigin;
  noticeOnly?:true;
  contextRecovery?:true;
  priorContextRecovery?:true;
  startedAt:number;
  submitted?:true;
}

export interface AgyCustodyRequest {
  requestKey:string;
  origin?:AgyPromptOrigin|null;
  requestSeq:number;
  receivedAt:number;
  replyId?:number;
}


export interface AgyCustodySnapshot {
  scope:AgyMemberScope;
  generation:string;
  holder?:OwnedIdentity;
  sessionId?:string;

  ack:number;
  prompt?:AgyCustodyPrompt;
  requests:readonly AgyCustodyRequest[];
  capabilities?:AgyCapabilities;
  options:readonly AgyOption[];
  profileOptionsKnown?:boolean;
  modelUnverified?:boolean;
  customProvider?:true;
  customLaunch?:boolean;
  expectedNativeImage?:string;
  pinnedAcpHost?:AgyAcpHostIdentity;
  compactOffered?:boolean;
  compactUsage?:AgyContextUsage;
  turnUsage?:AgyContextUsage;
  contextOverride?:string;
  recoveryPending?:'terminal'|'config_unverified'|'compact';
}

export interface AgyCustodyPort {
  current():boolean;
  save(snapshot:AgyCustodySnapshot):void;
  recovered?(scope:AgyMemberScope,generation:string):void;
  detached(scope:AgyMemberScope,generation:string,error?:unknown):void;
  retired(scope:AgyMemberScope,generation:string):void;
}

export interface AgyReattachOptions {
  access:'control'|'evidence'|'departed';
  commandId?:number;
  origin?:AgyPromptOrigin;
  receipt:(value:AgyPromptReceipt)=>Promise<void>;
  replies?:readonly {
    commandId:number;
    requestKey:string;
    receipt:(value:AgyNativeReplyReceipt)=>Promise<void>;
  }[];
}
