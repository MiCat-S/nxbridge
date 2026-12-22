import type {
  AgyAcpHostIdentity,AgyCapabilities,AgyNativeRequest,AgyPromptInput,AgyReadyState,AgyTranscriptRoot,AgyTurnProgress,
} from './contracts.js';
import type {agyContextPreferences} from './context-policy.js';
import type {AgyOption,AgyContextUsage} from './protocol.js';
import type {AgyRuntimeRecord} from './runtime-record.js';
import type {AgyInbound} from './stdio.js';
import type {AgyWire} from './holder-wire.js';
import type {AgyAdapterCustody} from './adapter-custody.js';
import type {AgyTools} from './background-tools.js';

export interface PendingNative {
  request: AgyNativeRequest;
  id: NonNullable<AgyInbound['id']>;
  answering: boolean;
  writing: boolean;
  replyId?:number;
  published?:true;
}

export type AgyTurnInput = Omit<AgyPromptInput, 'origin'> & {origin?:AgyPromptInput['origin']};

export interface Runtime {
  record: AgyRuntimeRecord;
  wire: AgyWire;
  custody?:AgyAdapterCustody;
  resume?:()=>void;
  restoredRequests?:Set<number>;
  contextPreferences: ReturnType<typeof agyContextPreferences>;
  transcriptRoot: AgyTranscriptRoot;
  capabilities?: AgyCapabilities;
  configuredBaseUrl?: string | null;
  customLaunch?:boolean;
  expectedNativeImage?:string;
  pinnedAcpHost?:AgyAcpHostIdentity;
  state: AgyReadyState;
  native: Map<string, PendingNative>;
  options: AgyOption[];
  profileOptionsKnown?:boolean;

  profileStale?:boolean;

  profileRecovery?:Set<number>;
  reportProfileAfterReplay?:()=>void;
  modelUnverified?:boolean;
  enabled: boolean;
  closing: boolean;
  guardedClose?:boolean;

  configuring: false | (()=>void);
  cancelling: boolean;
  attempt?: AgyTurnInput;
  promptSent: boolean;
  promptActivity?:boolean;
  turnProducedOutput?:boolean;
  turnModelResponse?:true;
  turnProgress?:AgyTurnProgress;
  opening: boolean;
  activeRoute?:true;
  replaying: boolean;
  idleProof: boolean;
  heldRevision?:number;
  backgroundTools:AgyTools;
  completedTools: Set<string>;
  recoveryPending?:'terminal'|'config_unverified'|'compact';
  compactOffered?: boolean;
  openingCommands?: {sessionId:string; compact:boolean};
  turnUsage?: AgyContextUsage;
  compactUsage?: AgyContextUsage;
}
