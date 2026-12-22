import { z } from 'zod';
import { nativeHealthSchema } from '../../broker/health/foreground-health.js';
import { nativeAutoModeSchema, nativeBackgroundSchema } from '../../hosts/claude/claude-auto-mode.js';
import {BridgeError} from '../../shared/errors.js';
import {MEMBER_RULE_GAP_CODES} from '../../shared/member-rule-capability.js';

export const memberRulesGapSchema=z.object({
  code:z.enum(MEMBER_RULE_GAP_CODES),version:z.string().min(1).max(128).optional(),
});

export interface ModContext {sessionId:string;binding?:unknown}


export async function modInput(argument:string|undefined,stdin:AsyncIterable<Uint8Array>=process.stdin):Promise<unknown>{
  if(argument!=='-')return JSON.parse(argument??'{}');
  const chunks:Uint8Array[]=[];let bytes=0;
  for await(const chunk of stdin){bytes+=chunk.byteLength;if(bytes>2*1024*1024)throw new BridgeError('input_too_large','Mod 输入超过限制。');chunks.push(chunk);}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export const nativeInboundSchema=z.object({policy:z.enum(['accept','hold','refuse','default','unknown']),source:z.enum(['policy','flag','user','project','local','invalid','default']).optional(),dialogExpiry:z.string().max(20).optional(),dialogTimeoutMs:z.number().int().positive().optional(),observedAt:z.number().finite().nonnegative()});

const profileValues=z.object({model:z.string().min(1).max(200).optional(),effort:z.union([z.string().min(1).max(40),z.number().finite()]).optional()});
export const nativeProfileSchema=z.object({model:z.string().min(1).max(200).optional(),flag:profileValues.optional(),effective:profileValues.optional(),effortOverride:z.string().min(1).max(40).optional(),runtimeEffort:profileValues.shape.effort.nullable(),effortUnverified:z.boolean().optional(),observedAt:z.number().finite().nonnegative()});
export type NativeProfile=z.infer<typeof nativeProfileSchema>;
export const nativeImageReceiverSchema=z.object({model:z.string().min(1).max(200),
  provider_mode:z.enum(['anthropic','bedrock','vertex','foundry','unknown']),base_path:z.enum(['/','/v1']).optional(),base_url:z.string().max(4096).nullable().optional()});
export type NativeImageReceiver=z.infer<typeof nativeImageReceiverSchema>;
export const nativeProfileEffort=(profile:NativeProfile)=>profile.effortOverride??(profile.effortUnverified?undefined:profile.runtimeEffort!==undefined?profile.runtimeEffort??undefined:profile.effective?.effort);
export const nativeDecisionSchema=z.object({bash:z.enum(['allow','ask','deny']),rule:z.string().max(200).optional(),observedAt:z.number().finite().nonnegative()});
const userSurfaceSchema=z.enum(['composer','desktop','vscode']);
export const nativeSessionSchema=z.object({transcriptPath:z.string().min(1).max(4096).optional(),interactive:z.boolean().optional(),sdkUserPrompt:z.boolean().optional(),userSurface:userSurfaceSchema.optional()});
export type NativeDecision=z.infer<typeof nativeDecisionSchema>;

const turnId=z.string().min(1).max(256),at=z.number().finite().nonnegative(),count=z.number().int().safe().nonnegative();
export const modContextRecoverySchema=z.object({floorAt:at,startedAt:at,endedAt:at.optional(),completedAt:at});
export const claudeTurnStatsSchema=z.object({startedAt:at,covered:z.boolean(),actions:count,workTools:count,lastWorkAt:at.optional(),
  roomMessageIds:z.array(z.string().min(1).max(128)).max(32).optional(),
  sends:z.array(z.object({message_id:z.string().min(1).max(128),step:count})).max(16).optional(),lastWorkStep:count.optional(),
  partnerDriven:z.boolean().optional(),partnerMessageIds:z.array(z.string().min(1).max(128)).max(16).optional()});
export const claudeTurnBackgroundSchema=z.object({tasks:count.optional(),crons:count.optional()});
export const claudeTurnStopSchema=z.object({turn_id:turnId,stop_hook_active:z.boolean(),stats:claudeTurnStatsSchema,background:claudeTurnBackgroundSchema,deadline_at:at.optional()});
export const claudeTurnCompletedSchema=z.object({turn_id:turnId,completed_at:at,stats:claudeTurnStatsSchema,background:claudeTurnBackgroundSchema,
  interventions:z.array(z.object({id:z.string().min(1).max(128),inert:z.boolean()})).max(16)});
export const claudeHumanPromptSchema=z.object({human_origin:userSurfaceSchema,human_turn_id:turnId,human_input_at:at});

export const claudeSdkPromptSchema=z.object({sdk_user_prompt:z.literal(true),human_turn_id:turnId,human_input_at:at,
  human_origin:z.undefined().optional(),composer_credential:z.undefined().optional()});


export const modContextSchema=z.object({
  manual_reload:z.boolean().optional(),
  room_capability:z.literal(1).optional(),formation_capability:z.literal([1,2]).optional(),formation_form:z.boolean().optional(),image_receiver:nativeImageReceiverSchema.optional(),
  neutral_rules_capability:z.literal(1).optional(),neutral_rules_revision:z.string().min(1).max(128).optional(),
  neutral_rules_gap:memberRulesGapSchema.optional(),
  sessionId:z.string(),inbox:z.string().min(1),cwd:z.string().optional(),
  binding:z.object({key:z.string(),epoch:z.string()}).optional(),contextStart:z.boolean().optional(),
  contextReason:z.enum(['reset','switch','fork','unknown']).optional(),
  nativePermission:z.object({mode:z.string(),observedAt:z.number().finite().nonnegative()}).optional(),
  nativeDecision:nativeDecisionSchema.optional(),
  nativeInbound:nativeInboundSchema.optional(),
  nativeProfile:nativeProfileSchema.optional(),
  nativeAutoMode:nativeAutoModeSchema.optional(),
  nativeBackground:nativeBackgroundSchema.optional(),
  nativeHealth:nativeHealthSchema.optional(),
  nativeSession:nativeSessionSchema.optional(),
});


const limits=nativeHealthSchema.shape.claudeRateLimits.unwrap();
const observedLimits=limits.extend({
  windows:z.array(limits.shape.windows.element.nullable().catch(null)).max(8)
    .transform(windows=>windows.filter(window=>window!==null)),
});
export const modReceiverSchema=modContextSchema.extend({
  manual_reload:modContextSchema.shape.manual_reload.catch(undefined),
  room_capability:modContextSchema.shape.room_capability.catch(undefined),
  formation_capability:modContextSchema.shape.formation_capability.catch(undefined),
  formation_form:modContextSchema.shape.formation_form.catch(undefined),
  neutral_rules_capability:modContextSchema.shape.neutral_rules_capability.catch(undefined),
  neutral_rules_gap:modContextSchema.shape.neutral_rules_gap.catch(undefined),
  neutral_rules_revision:modContextSchema.shape.neutral_rules_revision.catch(undefined),
  nativeHealth:nativeHealthSchema.extend({claudeRateLimits:observedLimits.optional().catch(undefined)}).optional().catch(undefined),
  nativeProfile:modContextSchema.shape.nativeProfile.catch(undefined),
  image_receiver:modContextSchema.shape.image_receiver.catch(undefined),
  nativeBackground:modContextSchema.shape.nativeBackground.catch(undefined),
});


export function modResponse(input:{contextStart?:unknown;binding?:unknown},value:unknown,context:ModContext):unknown{
  return Object.hasOwn(input,'contextStart')||input.binding!==undefined?{value,context}:value;
}


export function modMonitorAdmission(input:{operation:string;mod_revision?:unknown}):boolean{
  return input.operation==='monitor-prepare'||typeof input.mod_revision!=='string'||!input.mod_revision||input.mod_revision.length>128;
}
