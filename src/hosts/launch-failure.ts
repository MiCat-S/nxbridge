import {claudeRootDiagnostic} from '../shared/claude-launch-text.js';
import {launchEntryFacts} from '../shared/launch-entry.js';
import type {NativeInbound} from '../types.js';
import {CLAUDE_RESUME_FLAG_HOLD} from './claude/claude-resume.js';


const versionProbeCommand=(exe:string)=>process.platform==='win32'
  ?`& '${exe.replaceAll("'","''")}' --version`
  :`'${exe.replaceAll("'","'\\''")}' --version`;


export const LAUNCH_VERSION_PROBE_TEXT={
  desktop:(exe:string,detail:string)=>`暂时没能运行 ${exe} 核验版本（${detail}），所以没有启动。一直不行的话，在独立终端${process.platform==='win32'?'（PowerShell）':''}运行 ${versionProbeCommand(exe)}，看能不能正常显示版本号。`,
  unavailable:{zh:'暂时没能核验程序版本。一直不行的话，在独立终端用平时启动它的命令加 --version 运行一次，看能不能正常显示版本号。',
    en:'Program version could not be verified. If it persists, run the usual launch command with --version in an independent terminal to check it works.'},
  retrying:{zh:'暂时没能核验程序版本，nxbridge 会自动重试。一直不行的话，在独立终端用平时启动它的命令加 --version 运行一次，看能不能正常显示版本号。',
    en:'Program version could not be verified (retrying automatically). If it persists, run the usual launch command with --version in an independent terminal to check it works.'},
};


const entryFailures=new Set(['profile_version_unsupported','launch_version_unreadable','launch_image_ambiguous','launch_profile_missing','launch_command_missing','launch_command_invalid','cli_shim','invalid_config']);
const unavailableHistory=new Set(['session_not_found','resume_not_found','rollout_not_found']);
export const isHistoryUnavailable=(code:string|undefined)=>unavailableHistory.has(code??'');
const otherDeterministicFailures=new Set(['launch_provenance_missing','original_home_changed','cwd_mismatch',...unavailableHistory,'session_ambiguous','session_invalid','bootstrap_policy_unsupported','dedicated_mode_unsupported','workspace_untrusted','trust_required','restart_config_probe_unsupported',CLAUDE_RESUME_FLAG_HOLD]);

const retryableRestartConfigFailures=new Set(['restart_provider_unavailable','restart_provider_conflict','restart_config_unavailable','restart_config_probe_unavailable']);
export const retryableRestartConfigFailure=(code:string|undefined)=>retryableRestartConfigFailures.has(code??'');

export const launchReadFailureNeedsRecheck=(code:string|undefined)=>code==='invalid_config'||isHistoryUnavailable(code);
export const deterministicEntryFailure=(code:string|undefined)=>entryFailures.has(code??'');

const correctableLaunchFailures=new Set(['launch_owner_unverified','app_server_start_failed',
  'launch_proxy_unavailable','bootstrap_required','bootstrap_policy_unsupported','dedicated_mode_unsupported',
  'workspace_untrusted','trust_required','autonomous_policy_unavailable','recommended_model_unavailable',
  'claude_bypass_consent_required','claude_bypass_disabled','claude_inbound_restricted']);
export const pairLaunchRetryable=(code:string|undefined)=>deterministicEntryFailure(code)||correctableLaunchFailures.has(code??'');
export const claudeBypassPrerequisite=(code:string|undefined)=>!!claudeRootDiagnostic(code)||code==='claude_bypass_consent_required'||code==='claude_bypass_disabled';

export function claudeLaunchFacts(error:unknown){
  const detail=error as {code?:string;claudeConfigHome?:string;claudePolicySource?:'policy'|'user'|'project'|'local';claudePolicyFile?:string;claudeInbound?:NativeInbound;claudeMissing?:'mod'|'permission'|'inbound'|'identity';claudeDenial?:'ask'|'deny'|'allow'}|undefined;
  if(detail?.code==='claude_bypass_disabled'&&(detail.claudeDenial==='ask'||detail.claudeDenial==='deny'))
    return{claude:{denied:detail.claudeDenial}};
  if(detail?.code==='claude_policy_unverified'&&detail.claudeMissing)return{claude:{missing:detail.claudeMissing}};
  if(detail?.code==='claude_inbound_restricted'&&detail.claudeInbound){
    const {policy,source}=detail.claudeInbound;
    return{claude:{inbound:{policy,source}}};
  }
  if(detail?.claudeConfigHome){
    if(detail.code==='claude_bypass_consent_required')return{claude:{configHome:detail.claudeConfigHome}};
    if(detail.code==='claude_bypass_disabled'&&detail.claudePolicySource)return{claude:{policySource:detail.claudePolicySource,policyFile:detail.claudePolicyFile}};
  }
  return {};
}
export const launchFailureFacts=(error:unknown)=>({...claudeLaunchFacts(error),...launchEntryFacts(error)});
export function localClaudePrerequisite(error:unknown){
  const detail=error as {code?:string;claudeConfigHome?:string;claudeProfileId?:string}|undefined;
  if(detail?.code&&claudeBypassPrerequisite(detail.code)&&(claudeRootDiagnostic(detail.code)||detail.claudeConfigHome))
    return{code:detail.code,configHome:detail.claudeConfigHome,fingerprint:detail.code,...(detail.claudeProfileId?{proof:{profileId:detail.claudeProfileId}}:{})};
}
export function deterministicLaunchFailure(error:unknown):boolean{
  const code=(error as {code?:string})?.code;
  return !!localClaudePrerequisite(error)||deterministicEntryFailure(code)||otherDeterministicFailures.has(code??'');
}

