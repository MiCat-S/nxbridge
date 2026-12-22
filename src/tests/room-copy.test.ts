import test from 'node:test';
import assert from 'node:assert/strict';
import {questionRoutingLines,
  AGY_FIELD_DESCRIPTIONS,AGY_TOOL_DESCRIPTIONS,AGY_UNKNOWN_TOOL_MESSAGE,HOOK_DENY_REASONS,IMAGE_COPY,NATIVE_REQUEST_EXPIRED_MESSAGE,PAIR_VALID_CODES,PERMISSION_FIELD_TITLE,
  ROOM_CONTEXT_OVERRIDES,ROOM_FIELD_DESCRIPTIONS,ROOM_ONLY_CODES,agyRecoveryBlockedNotice,agyStatusText,roomCodeScope,roomErrorCodes,clip,deliveryHeldNotice,formatGlobalRoomRows,formatRoomStatus,
  memberJoinedText,nativeRequestLines,nativeRequestNotice,optionLabelZh,permissionMessage,permissionOptionLabels,permissionSummary,relativeWait,roomContextNotice,
  roomErrorText,roomImagesLine,roomReplyHint,roomSendResult,agyEnrollmentStatusText,launchFailureText,AGY_REARM,AGY_REASONS,type AgyFailureFacts,
  providerPauseStatusText,resumeClock,type ProviderPauseView,
} from '../integration/room-copy.js';
import type {ProviderPause} from '../broker/rooms/agy-provider-state.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import {userQuestionFeedback} from '../integration/mcp/question-audience.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const HAN=/\p{Script=Han}/u;

test('规则采纳缺口说明实际原因，不再承诺无需操作；加入者名称按数据提供',()=>{
  for(const rules_gap of [
    {code:'unsupported_engine' as const,version:'2.1.329'},
    {code:'unsupported_engine' as const},
    {code:'delivery_unverified' as const},
  ]){
    const text=agyEnrollmentStatusText([{name:'Claude',host:'claude',rules_gap}],'Codex');
    assert.match(text.en,/^Codex joins/);assert.match(text.zh,/^Codex 要等/);
    assert.doesNotMatch(text.en,/nothing to do/);assert.doesNotMatch(text.zh,/你不用做什么/);
    assert.doesNotMatch(text.en,HAN);
    if(rules_gap.code==='delivery_unverified')assert.match(text.en,/receipt not confirmed/);
    else assert.match(text.en,/can't confirm the new rules/);
  }
});

const CJK=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;

const UNMAPPED=['pairing_human_origin_required','room_changed','agy_room_duplicate','image_text_limit','image_capture_unavailable','handoff_busy','room_client_required',
  'room_member_required','root_tool_unverified','native_request_unavailable','composer_unverified','runtime_in_use','runtime_room_managed','room_host_required','invalid_hook_host',
  'room_session_required','room_recovery_held','invalid_room_route','room_required','legacy_pair','room_addressee_required','room_topic_required','topic_changed',
  'message_unavailable','room_invalid_member','room_invalid_roster','room_claim_changed','image_count_limit','image_source_ambiguous','image_batch_limit','image_size',
  'image_invalid','image_capture_expired','image_capture_busy','image_capture_write','image_format_unsupported','image_decoder_failed','image_decode_timeout',
  'image_animation_unsupported','image_dimensions','image_render_limit','image_type_mismatch','image_scope_paused','room_route_changed','room_missing',
  'room_promotion_pending','question_changed','ambiguous_reply','unknown_room_member','ambiguous_room_member','image_render_failed',
  'agy_profile_busy','agy_profile_unsupported','agy_profile_unverified','agy_profile_unapplied','agy_invalid_native_decision','agy_room_changed'];

const AGY_RUNTIME=['agy_unavailable','agy_previous_unresolved','agy_render_unavailable','agy_stop_unverified','agy_open_pending',
  'agy_plugin_disabled','agy_plugin_unverified','agy_plugin_missing',
  'agy_stale_route','agy_adapter_closed','agy_launch_path','agy_open_conflict','agy_session_unverified','agy_resume_unsupported','agy_open_unverified',
  'agy_native_request_reused','agy_not_idle','agy_empty_prompt','agy_images_unsupported','agy_submit_fenced',
  'agy_protocol_version','agy_unconfirmed','agy_midturn_unconfirmed',
  'agy_record_unverified','agy_disconnected','agy_invalid_frame','agy_rpc_timeout','agy_frame_limit','agy_quota','agy_login_required','agy_rpc_-32000',
  'agy_idle_unverified','agy_recovery_resetting','agy_recovery_close_unverified','agy_recovery_close_unsupported','agy_recovery_already_used',
  'agy_recovery_active_tools','agy_recovery_config_unverified',
  'agy_native_user_unavailable','agy_native_user_ambiguous','agy_refusal','agy_cancelled',
  'agy_model_not_found','agy_provider_error','agy_permission_denied','agy_spend_cap','agy_turn_no_output'];

test('每个未映射的房间代码都有英文模型文字；用户文字是中文且叫“房间”',()=>{
  for(const code of [...UNMAPPED,...ROOM_ONLY_CODES,...ROOM_CONTEXT_OVERRIDES,...AGY_RUNTIME]){
    const text=roomErrorText(code,{name:'gemni',ref:'ab12',members:['claude','codex','gemini']});
    assert.ok(text,code);
    assert.ok(text.model.length>10,code);
    assert.doesNotMatch(text.model,CJK,code);
    if(text.user){assert.match(text.user,HAN,code);assert.doesNotMatch(text.user,/聊天室/,code);}

    if(text.user)assert.doesNotMatch(text.user,/^未发送|未发送；/,code);
  }
  assert.equal(roomErrorText('some_pair_code'),undefined);

  for(const code of ['agy_claim_changed','agy_native_stale','agy_no_active_prompt','agy_close_unsupported','agy_close_unverified','agy_mcp_unverified'])assert.equal(roomErrorText(code),undefined,code);
  for(const code of UNMAPPED)assert.ok(roomErrorCodes().includes(code),code);
  for(const code of roomErrorCodes())assert.doesNotMatch(roomErrorText(code,{name:'x',ref:'y',members:['a']})!.model,CJK,code);
  assert.equal(roomErrorText('unknown_tool'),undefined);
  assert.equal(AGY_UNKNOWN_TOOL_MESSAGE,'not a room tool; Gemini uses room tools only');
});

test('收件人和回复编号错误带上名单和编号，让模型自己改',()=>{
  assert.deepEqual(roomErrorText('unknown_room_member',{name:'gemni',members:['codex','gemini']}),
    {model:"not sent: no member 'gemni'; members: codex, gemini; fix to + resend",user:'没有名叫“gemni”的成员。当前成员：codex、gemini。'});
  assert.match(roomErrorText('unknown_room_member',{name:'x'})!.model,/members -> status/);
  assert.equal(roomErrorText('unknown_reply',{ref:'ab12'})!.model,"not sent: reply ref ab12 matches no msg here; use header's reply address");
  assert.match(roomErrorText('agy_quota')!.model,/^Gemini out of quota/);
  assert.equal(roomErrorText('agy_stop_unverified')!.model,'Gemini turn end or process close could not be confirmed; check status before resending');
  assert.deepEqual(roomErrorText('agy_invalid_native_decision'),{model:'answer did not match the pending Gemini permission/form request; not applied',user:'这个回答和 Gemini 的请求对不上，没有生效。'});
  assert.match(roomErrorText('agy_room_changed')!.model,/room membership changed; re-check status/);
  assert.deepEqual(roomErrorText('unpaired'),{model:'pair-only command; this window is in a room (use room tools)',user:'这是两人配对才有的操作，这个窗口在房间里。'});

  assert.deepEqual(roomErrorText('paused',{room_id:'r-7'}),{model:'room r-7 paused; msgs kept; resume on user request via `nxbridge room resume --room r-7`',user:'房间已暂停，消息已保留。运行 nxbridge room resume --room r-7 恢复。'});
  assert.deepEqual(roomErrorText('paused'),{model:'pair/room paused; msgs kept; user resumes',user:'房间已暂停，消息已保留。'});
  assert.deepEqual(roomErrorText('runtime_in_use',{room_id:'r-7',member_id:'m-1'}),{model:'refused: member still in room r-7; nothing stopped; to reclaim on user request, run `nxbridge room leave --room r-7 --member m-1` then `nxbridge retire --member m-1`',
    user:'这个成员还在房间里，nxbridge 不会回收它。要回收的话，先运行 nxbridge room leave --room r-7 --member m-1 让它离开，再运行 nxbridge retire --member m-1。'});
  assert.match(roomErrorText('runtime_in_use')!.user!,/先运行 nxbridge room leave --room <房间 ID> --member <成员 ID>/);

  assert.deepEqual(roomErrorText('room_required'),{model:"not sent: op, close and reply links work only in an already formed room and can't form one; send a plain msg first (your first send forms the room) or ask the user to form one",user:'这个操作只能在已经组成的房间里用（转达、结案和回复链接都不能用来组房间）；先发一条普通消息就会组房间。'});
  assert.match(roomErrorText('agy_prompt_limit')!.model,/shorten|shorter/);
  assert.match(roomErrorText('agy_prompt_limit')!.user!,/文件路径/);
});

test('Gemini 状态：按原因给中英文，带相对时间，不承诺自动送达',()=>{
  const now=1_000_000;
  assert.deepEqual(agyStatusText({state:'offline',code:'agy_quota',nextAt:now+120_000,now}),
    {en:'Gemini: out of quota; msgs kept, auto-retry ~2m',zh:'Gemini 的额度暂时用完了；发给它的消息先保存着，nxbridge 约 2 分钟后自动重试'});
  assert.match(agyStatusText({state:'offline',code:'agy_login_required',nextAt:now+30_000,now})!.en,/auto-retry ~30s$/);
  assert.match(agyStatusText({state:'offline',code:'agy_open_conflict',nextAt:now+300_000,now})!.zh,/约 5 分钟后再重试/);
  assert.equal(agyStatusText({state:'offline',code:'agy_unavailable',nextAt:now+30_000,now})!.en,'Gemini: agy not found or failed to start; user checks install / hosts.agy.binary; msgs kept, auto-retry ~30s');
  assert.match(agyStatusText({state:'offline',code:'agy_login_required',now})!.zh,/认证暂时不可用/);
  assert.match(agyStatusText({state:'offline',code:'agy_rpc_-32000',now})!.en,/agy error -32000/);

  assert.equal(agyStatusText({state:'held',code:'agy_idle_unverified',now})!.en,'Gemini: idle state unverified; msgs held');
  assert.match(agyStatusText({state:'held',code:'agy_stop_unverified',recoveryPossible:true,now})!.zh,/可能只完成了一部分.*可能先重置/);
  assert.match(agyStatusText({state:'held',code:'agy_recovery_resetting',now})!.zh,/正在重置/);
  const failedReset=agyStatusText({state:'held',code:'agy_recovery_close_unverified',now,memberId:'g1',canRearm:true})!;
  assert.match(failedReset.en,/Could not verify.*old process closed.*Messages resume/);
  assert.doesNotMatch(failedReset.en,/auto-retry|set_enabled/);
  assert.match(failedReset.zh,/nxbridge on agy --member g1/);assert.doesNotMatch(failedReset.zh,/\/nxbridge off agy/);
  assert.doesNotMatch(failedReset.zh,/让成员把 Gemini 停用再启用/);
  assert.doesNotMatch(agyRecoveryBlockedNotice('agy_recovery_close_unsupported'),/reset failed|via set_enabled/);
  assert.doesNotMatch(agyRecoveryBlockedNotice('agy_recovery_already_used'),/reset failed|via set_enabled/);
  assert.match(agyRecoveryBlockedNotice('agy_recovery_already_used'),/\/nxbridge on agy/);
  assert.doesNotMatch(agyRecoveryBlockedNotice('agy_recovery_already_used'),/\/nxbridge off agy/);
  assert.match(agyStatusText({state:'offline',now})!.zh,/没有运行，有消息给它时会自动启动/);
  assert.doesNotMatch(agyStatusText({state:'offline',code:'agy_claim_changed',nextAt:now-1,now})!.en,/auto-retry/);
  assert.match(agyStatusText({state:'waiting_user',code:'agy_native_user_unavailable',now})!.zh,/已按“取消”告诉它/);
  assert.match(agyStatusText({state:'disabled',now})!.en,/off \(hosts\.agy\.enabled=false\); not woken.*Claude\/Codex can propose.*nxbridge config set hosts\.agy\.enabled true/);
  assert.match(agyStatusText({state:'disabled',now})!.zh,/hosts\.agy\.enabled=false.*提出提案的窗口确认.*运行 nxbridge config set hosts\.agy\.enabled true/);
  assert.deepEqual(agyStatusText({state:'disabled',code:'host_disabled',now}),agyStatusText({state:'disabled',now}));
  assert.match(agyStatusText({state:'disabled',code:'member_disabled',now})!.zh,/\/nxbridge on agy.*nxbridge on agy/);
  assert.doesNotMatch(agyStatusText({state:'disabled',code:'member_disabled',now})!.zh,/hosts\.agy\.enabled/);
  for(const state of ['ready','busy','starting'])assert.equal(agyStatusText({state,now}),undefined);
  assert.equal(agyStatusText({state:'held',now}),undefined);
  for(const code of AGY_RUNTIME){
    const text=agyStatusText({state:'offline',code,nextAt:now+5_000,now})!;
    assert.doesNotMatch(text.en,HAN);assert.doesNotMatch(text.en,/agy_/);assert.doesNotMatch(text.zh,/agy_|房间|自动送达/);
  }
  assert.deepEqual(relativeWait(now+61_000,now),{en:'~1m',zh:'约 1 分钟后'});
  assert.deepEqual(relativeWait(now+2_000,now),{en:'~5s',zh:'约 5 秒后'});
});

const REARM_ZH='让它继续：告诉 AI 一声就行，或者在 Claude 输入框输入 /nxbridge on agy（命令行用 nxbridge on agy）',REARM_EN="user types /nxbridge on agy in Claude, or on user's word AI re-enables (set_enabled on, or nxbridge on agy)";
const UNSEEN={zh:'上一轮收到的消息没有看到它处理，不会自动重发',en:'no work seen on the last msg; not auto-resent'};

const fail=(code:string,extra:Partial<AgyFailureFacts>={}):AgyFailureFacts=>({code,partial:false,at:1,...extra});
const pause=(kind:ProviderPause['kind'],attempts=1,resumeAt?:number):ProviderPause=>({kind,attempts,...(resumeAt===undefined?{}:{resumeAt}),configFingerprint:'f',observedAt:1});

const pauseRow=(now:number)=>(turnFailure:AgyFailureFacts,providerPause:ProviderPause,extra:{recommendedModel?:string;memberId?:string;rearmPending?:boolean;modelSelectionProtected?:boolean}={memberId:'g1'})=>
  agyStatusText({state:'held',code:turnFailure.code,nextAt:providerPause.resumeAt,now,turnFailure,providerPause,...extra})!;

test('Gemini 暂停状态 R1–R3：服务报错定时恢复，到上限或重复 404 后暂停并由用户放行',()=>{
  const now=1_000_000,row=pauseRow(now);
  assert.equal(REARM_ZH,AGY_REARM.zh);assert.equal(REARM_EN,AGY_REARM.en);

  assert.deepEqual(row(fail('agy_provider_error',{httpStatus:503,model:'gemini-x'}),pause('provider_error',1,now+60_000)),{
    zh:`Gemini 上一轮失败：模型服务暂时不可用（返回 503）（当前模型：gemini-x）；${UNSEEN.zh}。之后的新消息先存着，nxbridge 约 1 分钟后自动恢复给它送消息。`,
    en:`Gemini: last turn failed: model service temporarily unavailable (503) (model: gemini-x); ${UNSEEN.en}; new msgs kept, delivery resumes ~1m`});
  assert.deepEqual(row(fail('agy_provider_error',{httpStatus:404}),pause('provider_error',1,now+60_000)),{
    zh:`Gemini 上一轮失败：模型服务拒绝了请求（返回 404）（模型未知）；${UNSEEN.zh}。之后的新消息先存着，nxbridge 约 1 分钟后自动恢复给它送消息。`,
    en:`Gemini: last turn failed: model service refused the request (404) (model: unknown); ${UNSEEN.en}; new msgs kept, delivery resumes ~1m`});
  assert.match(row(fail('agy_provider_error'),pause('provider_error',2,now+300_000)).zh,/^Gemini 上一轮失败：模型请求失败（模型未知）；.*约 5 分钟后自动恢复/);
  const timeout=fail('agy_provider_error',{httpStatus:504,upstreamStatus:'DEADLINE_EXCEEDED'});
  const timed=row(timeout,pause('provider_error',1,now+60_000));
  assert.match(timed.zh,/模型请求超时（模型服务没有及时响应）.*不会自动重发.*约 1 分钟后自动恢复/);
  assert.match(timed.en,/model request timed out.*not auto-resent.*resumes ~1m/);
  assert.match(deliveryHeldNotice({id:'deadline',failure:timeout}),/model request timed out/);

  const unavailable=row(fail('agy_unavailable',{model:'gemini-x'}),pause('provider_error',3,now+900_000));
  assert.match(unavailable.zh,/^Gemini 上一轮失败：找不到 agy 程序或没能启动：请确认已安装，或在 nxbridge 配置里填写 hosts\.agy\.binary；.*nxbridge 约 15 分钟后自动恢复给它送消息。$/);
  assert.doesNotMatch(unavailable.zh,/当前模型|模型未知/);assert.match(unavailable.en,/delivery resumes ~15m$/);

  assert.deepEqual(row(fail('agy_provider_error',{httpStatus:503,model:'gemini-x'}),pause('provider_error',4)),{
    zh:`Gemini 连续 4 轮失败：模型服务暂时不可用（返回 503）；${UNSEEN.zh}。已暂停给它送消息，新消息先存着；服务恢复后${REARM_ZH}。`,
    en:`Gemini: 4 turns failed in a row: model service temporarily unavailable (503); ${UNSEEN.en}; paused, new msgs kept; after the service recovers ${REARM_EN}`});

  assert.deepEqual(row(fail('agy_provider_error',{httpStatus:404,model:'gemini-x'}),pause('provider_error',2)),{
    zh:`Gemini 又一轮失败：模型服务拒绝了请求（返回 404）（当前模型：gemini-x）；${UNSEEN.zh}。已暂停给它送消息，新消息先存着；请检查模型服务地址、代理或模型设置，改好后${REARM_ZH}。`,
    en:`Gemini: another turn failed: model service refused the request (404) (model: gemini-x); ${UNSEEN.en}; paused, new msgs kept; after fixing the model service address, proxy or model setting ${REARM_EN}`});
});

test('Gemini 暂停状态 R4–R10：模型不可用给换模型命令，其余按原因写修复和放行',()=>{
  const now=1_000_000,row=pauseRow(now);
  const missing=pause('model_unavailable');

  for(const profileSource of ['recommended',undefined] as const)assert.deepEqual(row(fail('agy_model_not_found',{model:'gemini-x',...(profileSource?{profileSource}:{})}),missing,{memberId:'g1',recommendedModel:'gemini-4-neon'}),{
    zh:`Gemini 上一轮失败：模型「gemini-x」在当前模型服务上不可用（返回 404）；${UNSEEN.zh}。已暂停给它送消息，新消息先存着；换成能用的模型就会继续：nxbridge partner-profile agy --member g1 --model gemini-4-neon`,
    en:`Gemini: last turn failed: model 'gemini-x' unavailable on its model service (404); ${UNSEEN.en}; paused, new msgs kept; you may switch it: partner_profile(target_member_id="g1", model="gemini-4-neon"), then tell the user`});
  const ask='ask the user which model, then partner_profile(target_member_id="g1", model=<chosen>)';

  for(const profileSource of ['explicit','config','frozen','host'] as const){
    const chosen=row(fail('agy_model_not_found',{model:'gemini-x',profileSource}),missing,{memberId:'g1',recommendedModel:'gemini-4-neon'});
    assert.match(chosen.zh,/--model gemini-4-neon$/,profileSource);assert.ok(chosen.en.endsWith(ask),profileSource);assert.doesNotMatch(chosen.en,/you may switch/,profileSource);
  }

  const protectedRow=row(fail('agy_model_not_found',{model:'gemini-x',profileSource:'recommended'}),missing,{memberId:'g1',recommendedModel:'gemini-4-neon',modelSelectionProtected:true});
  assert.match(protectedRow.zh,/--member g1 --model gemini-4-neon$/);assert.ok(protectedRow.en.endsWith(ask));assert.doesNotMatch(protectedRow.en,/you may switch/);

  for(const [failure,recommendedModel] of [[fail('agy_model_not_found',{model:'models/gemini-4-neon'}),'gemini-4-neon'],[fail('agy_model_not_found',{model:'gemini-x'}),undefined],[fail('agy_model_not_found'),'gemini-4-neon']] as const){
    const text=row(failure,missing,{memberId:'g1',...(recommendedModel?{recommendedModel}:{})});
    assert.match(text.zh,/--member g1 --model <模型名>$/);assert.ok(text.en.endsWith(ask));
  }
  assert.match(row(fail('agy_model_not_found'),missing).zh,/^Gemini 上一轮失败：当前模型在当前模型服务上不可用（返回 404）；/);
  assert.match(row(fail('agy_model_not_found'),missing,{}).zh,/--member <id> --model <模型名>$/);

  assert.deepEqual(row(fail('agy_permission_denied',{httpStatus:403,model:'gemini-x'}),pause('provider_error')),{
    zh:`Gemini 上一轮失败：模型服务拒绝了请求（返回 403）（当前模型：gemini-x）；${UNSEEN.zh}。已暂停给它送消息，新消息先存着；请检查账号权限或代理设置，改好后${REARM_ZH}。`,
    en:`Gemini: last turn failed: model service refused the request (403) (model: gemini-x); ${UNSEEN.en}; paused, new msgs kept; after fixing account permissions or proxy settings ${REARM_EN}`});

  const login={zh:'Gemini 的登录已过期，发给 Gemini 的消息先留着。在终端运行 agy acp --login 重新登录，登录成功后会自动接着送。',
    en:'Gemini sign-in expired. Messages to Gemini held. Run agy acp --login in a terminal. Delivery resumes after sign-in.'};
  assert.deepEqual(row(fail('agy_login_required',{authNeedsLogin:true}),pause('auth_required',1,now+30_000)),login);
  assert.deepEqual(row(fail('agy_login_required',{phase:'open',authNeedsLogin:true}),pause('auth_required')),login);
  const temporary={zh:'Gemini 的认证暂时不可用，nxbridge 会自动重试。消息都在，上一轮不会自动重发。',
    en:'Gemini: authentication temporarily unavailable; nxbridge retries automatically. Msgs kept; prior turn is not replayed'};
  assert.deepEqual(row(fail('agy_login_required'),pause('auth_required',1,now+30_000)),temporary);
  assert.deepEqual(row(fail('agy_login_required'),pause('auth_required',1,now-1)),temporary);
  const explicit=fail('agy_login_required',{authNeedsLogin:true,at:now-60_000});
  const retry={...pause('auth_required',2,now+900_000),observedAt:now-60_000};
  assert.deepEqual(row(explicit,{...retry,authSince:now-299_999}),temporary);
  assert.deepEqual(row(explicit,{...retry,authSince:now-300_000}),login);

  const cap={zh:'Gemini 的账号预付余额或消费额度用完了；充值或调高额度后会自动继续，发给它的消息先存着。',en:'Gemini: prepaid balance or spend cap used up; user tops up or raises the cap; auto-continues after, msgs kept'};
  assert.deepEqual(row(fail('agy_spend_cap',{phase:'open'}),pause('spend_cap',1,now+900_000)),cap);
  assert.deepEqual(row(fail('agy_spend_cap',{phase:'open'}),pause('spend_cap')),cap);
  assert.deepEqual(row(fail('agy_spend_cap'),pause('spend_cap',1,now+900_000)),cap);
  assert.deepEqual(row(fail('agy_spend_cap',{phase:'turn'}),pause('spend_cap')),{
    zh:`Gemini 上一轮失败：账号的预付余额或消费额度用完了；${UNSEEN.zh}。已暂停给它送消息，新消息先存着；充值或调高额度后${REARM_ZH}。`,
    en:`Gemini: last turn failed: prepaid balance or spend cap used up; ${UNSEEN.en}; paused, new msgs kept; after a top-up or a higher cap ${REARM_EN}`});

  assert.deepEqual(row(fail('agy_turn_no_output'),pause('unconfirmed')),{
    zh:`Gemini 上一轮没有任何输出就结束了，原因不明；上一轮收到的消息不会自动重发。已暂停给它送消息，新消息先存着；${REARM_ZH}。`,
    en:`Gemini: last turn ended w/o any output; cause unknown; last msg not auto-resent; paused, new msgs kept; ${REARM_EN}`});

  const partial={zh:'它处理到一半停下了，已做的部分保留，剩下的不会自动接着做',en:'stopped partway; work so far kept; rest not auto-resumed'};
  assert.deepEqual(row(fail('agy_provider_error',{httpStatus:503,model:'gemini-x',partial:true}),pause('provider_error')),{
    zh:`Gemini 上一轮失败：模型服务暂时不可用（返回 503）；${partial.zh}。已暂停给它送消息，新消息先存着；确认它做到哪一步后${REARM_ZH}。`,
    en:`Gemini: last turn failed: model service temporarily unavailable (503); ${partial.en}; paused, new msgs kept; after checking how far it got ${REARM_EN}`});
  assert.match(row(fail('agy_quota',{httpStatus:429,partial:true}),pause('quota')).zh,new RegExp(`^Gemini 上一轮失败：模型服务限流或额度不足（返回 429）；${partial.zh}。.*确认它做到哪一步后`));
  assert.match(row(fail('agy_permission_denied',{partial:true}),pause('provider_error')).zh,new RegExp(`（模型未知）；${partial.zh}。.*请检查账号权限或代理设置，改好后`));

  const partialLogin=row(fail('agy_login_required',{partial:true}),pause('auth_required'));
  assert.deepEqual(partialLogin,{
    zh:'Gemini 的认证暂时不可用，nxbridge 会自动重试。本轮已做的部分保留，原文不会自动重发。',
    en:'Gemini: authentication temporarily unavailable; nxbridge retries automatically. Work so far kept; prior turn is not replayed'});

  const partialCap=row(fail('agy_spend_cap',{partial:true}),pause('spend_cap',1,now+900_000));
  assert.match(partialCap.zh,new RegExp(`^Gemini 上一轮失败：账号的预付余额或消费额度用完了；${partial.zh}。.*充值或调高额度后`));
  for(const text of [partialLogin,partialCap])assert.doesNotMatch(text.zh,/会自动继续/);
  assert.match(row(fail('agy_spend_cap',{partial:true}),pause('spend_cap')).zh,new RegExp(`${partial.zh}。.*充值或调高额度后`));
  assert.match(row(fail('agy_model_not_found',{model:'gemini-x',partial:true}),missing).zh,new RegExp(`${partial.zh}。.*换成能用的模型就会继续`));
});

test('Gemini 启动时失败不说上一轮也不说消息结局；额度沿用原重试说明；拒答不暂停但写明',()=>{
  const now=1_000_000,row=pauseRow(now);
  assert.deepEqual(row(fail('agy_provider_error',{httpStatus:503,phase:'open'}),pause('provider_error',1,now+60_000)),{
    zh:'Gemini 没能启动：模型服务暂时不可用（返回 503）；发给它的消息先存着，nxbridge 约 1 分钟后自动再试。',en:'Gemini: failed to start: model service temporarily unavailable (503); msgs kept, auto-retry ~1m'});
  assert.deepEqual(row(fail('agy_permission_denied',{phase:'open'}),pause('provider_error')),{
    zh:`Gemini 没能启动：模型服务拒绝了请求（返回 403）；发给它的消息先存着；请检查账号权限或代理设置，改好后${REARM_ZH}。`,
    en:`Gemini: failed to start: model service refused the request (403); msgs kept; after fixing account permissions or proxy settings ${REARM_EN}`});
  assert.equal(row(fail('agy_provider_error',{httpStatus:503,phase:'open'}),pause('provider_error',4)).zh,`Gemini 没能启动：模型服务暂时不可用（返回 503）；发给它的消息先存着；服务恢复后${REARM_ZH}。`);

  for(const at of [undefined,now+60_000,now])assert.deepEqual(row(fail('agy_unavailable',{phase:'open'}),pause('provider_error',1,at)),{
    zh:'Gemini 找不到 agy 程序或没能启动：请确认已安装，或在 nxbridge 配置里填写 hosts.agy.binary。消息先留着，恢复后自动接着送。',
    en:'Gemini: agy not found or failed to start; user checks install / hosts.agy.binary. Messages held until available.'});
  assert.equal(row(fail('agy_model_not_found',{model:'gemini-x',phase:'open'}),pause('model_unavailable')).zh,
    'Gemini 没能启动：模型「gemini-x」在当前模型服务上不可用（返回 404）；发给它的消息先存着；换成能用的模型就会继续：nxbridge partner-profile agy --member g1 --model <模型名>');
  for(const [failure,providerPause] of [[fail('agy_unavailable',{phase:'open'}),pause('provider_error',1,now+60_000)],[fail('agy_provider_error',{httpStatus:404,phase:'open'}),pause('provider_error',2)]] as const){
    const text=row(failure,providerPause);
    assert.doesNotMatch(text.zh,/上一轮|没有看到它处理|处理到一半/);assert.doesNotMatch(text.en,/last turn|no work seen|partway/);
  }

  assert.deepEqual(row(fail('agy_quota'),pause('quota',1,now+120_000)),agyStatusText({state:'offline',code:'agy_quota',nextAt:now+120_000,now}));

  const refusal={zh:'Gemini 的模型拒绝处理上一轮收到的消息，没有自动重发；新消息照常送给它。',en:'Gemini: its model refused the last msg; not auto-resent; new msgs still delivered'};
  assert.deepEqual(agyStatusText({state:'ready',code:'agy_refusal',nextAt:now+5_000,now,turnFailure:fail('agy_refusal',{at:now-299999})}),refusal);
  assert.deepEqual(agyStatusText({state:'ready',now,turnFailure:fail('agy_refusal',{at:now})}),refusal);
  for(const at of [undefined,now+1,now-300000])
    assert.equal(agyStatusText({state:'ready',now,turnFailure:fail('agy_refusal',{at})}),undefined);
  for(const text of [row(fail('agy_turn_no_output'),pause('unconfirmed')),row(fail('agy_model_not_found'),pause('model_unavailable')),row(fail('agy_unavailable',{phase:'open'}),pause('provider_error'))]){
    assert.doesNotMatch(text.en,CJK);assert.doesNotMatch(text.zh,/agy_|房间|自动送达/);
  }
});

test('恢复时间已过就是已放行：暂停记录还在也按正常成员显示；成员在忙时只写进度，不写旧的失败',()=>{
  const now=1_000_000,progress={kind:'tool' as const,at:now-1_000},failure=fail('agy_provider_error',{httpStatus:503});

  for(const [state,resumeAt] of [['ready',now-1],['held',now],['offline',now-60_000]] as const)
    assert.equal(agyStatusText({state,code:'agy_provider_error',nextAt:resumeAt,now,turnFailure:failure,providerPause:pause('provider_error',2,resumeAt)}),undefined,state);
  assert.equal(agyStatusText({state:'held',code:'agy_quota',nextAt:now-1,now,turnFailure:fail('agy_quota'),providerPause:pause('quota',1,now-1)}),undefined);

  assert.equal(agyStatusText({state:'held',code:'agy_refusal',nextAt:now-1,now,turnFailure:fail('agy_refusal',{at:now-500}),providerPause:pause('provider_error',2,now-1)})!.zh,
    'Gemini 的模型拒绝处理上一轮收到的消息，没有自动重发；新消息照常送给它。');

  for(const code of ['agy_unconfirmed','agy_cancelled','agy_rpc_timeout','agy_disconnected'])for(const recoveryPossible of [undefined,true] as const)
    for(const [state,resumeAt] of [['held',now-1],['held',undefined],['offline',now-1],['ready',now-1]] as const){
      const input={state,code,nextAt:resumeAt,now,turnFailure:fail(code,{at:now-500}),...(recoveryPossible?{recoveryPossible}:{})};
      assert.deepEqual(agyStatusText({...input,providerPause:pause('provider_error',2,resumeAt)}),agyStatusText(input),`${code} ${state} ${resumeAt}`);
    }
  assert.match(agyStatusText({state:'held',code:'agy_unconfirmed',now,turnFailure:fail('agy_unconfirmed',{at:now-500}),providerPause:pause('provider_error',2,now-1)})!.zh,/^Gemini /);

  assert.match(agyStatusText({state:'held',code:'agy_provider_error',nextAt:now+1,now,turnFailure:failure,providerPause:pause('provider_error',2,now+1)})!.zh,/自动恢复给它送消息。$/);
  assert.match(agyStatusText({state:'held',code:'agy_provider_error',now,turnFailure:failure,providerPause:pause('provider_error',4)})!.zh,/已暂停给它送消息/);

  const busy='Gemini：正在使用工具（1 秒前）';
  for(const providerPause of [undefined,pause('provider_error',2,now-1),pause('provider_error',4)]){
    assert.equal(agyStatusText({state:'busy',now,progress,turnFailure:failure,...(providerPause?{providerPause}:{})})!.zh,busy);
    assert.equal(agyStatusText({state:'busy',now,turnFailure:failure,...(providerPause?{providerPause}:{})}),undefined);
  }
  assert.equal(agyStatusText({state:'busy',now,progress,turnFailure:fail('agy_refusal')})!.zh,busy);

  assert.equal(agyStatusText({state:'held',code:'agy_provider_error',now,progress,turnFailure:failure,providerPause:pause('provider_error',4)})!.zh,busy);
});

test('没有暂停事实、事实已过期或成员在忙时，Gemini 状态与原来一致',()=>{
  const now=1_000_000,providerPause=pause('provider_error',4);
  const legacy=(input:Parameters<typeof agyStatusText>[0])=>agyStatusText(input);

  for(const code of ['agy_disconnected','agy_stop_unverified','agy_provider_error'])
    assert.deepEqual(agyStatusText({state:'held',code,now,turnFailure:fail(code)}),legacy({state:'held',code,now}),code);
  assert.deepEqual(agyStatusText({state:'ready',code:'agy_rpc_-32602',nextAt:now+5_000,now,turnFailure:fail('agy_rpc_-32602')}),legacy({state:'ready',code:'agy_rpc_-32602',nextAt:now+5_000,now}));

  assert.deepEqual(agyStatusText({state:'held',code:'agy_recovery_close_unverified',now,turnFailure:fail('agy_provider_error'),providerPause}),legacy({state:'held',code:'agy_recovery_close_unverified',now}));

  const progress={kind:'thinking' as const,at:now-2_000};
  assert.deepEqual(agyStatusText({state:'busy',now,progress,turnFailure:fail('agy_provider_error'),providerPause}),legacy({state:'busy',now,progress}));
  for(const state of ['waiting_user','disabled','starting','busy'])
    assert.deepEqual(agyStatusText({state,now,turnFailure:fail('agy_provider_error'),providerPause}),legacy({state,now}),state);
  assert.equal(agyStatusText({state:'ready',now,turnFailure:fail('agy_provider_error')}),undefined);
});

test('恢复停放五种原因共用放行出口，只有带事件编号时提示成员重试',()=>{
  for(const code of ['agy_recovery_close_unverified','agy_recovery_close_unsupported','agy_recovery_already_used','agy_recovery_config_unverified','agy_recovery_active_tools'] as const){
    const reason=AGY_REASONS[code]!;
    assert.match(reason.zh,/暂停了：.+发给它的消息先留着.*\/nxbridge on agy.*命令行/);
    assert.match(reason.en,/paused: .+Messages kept.*\/nxbridge on agy.*AI re-enables it/);
    assert.doesNotMatch(reason.zh,/停用再启用/,code);assert.doesNotMatch(reason.en,/disabled \+ re-enabled/,code);
    assert.ok(agyRecoveryBlockedNotice(code).endsWith("(fix = on user's word: set_enabled on, or nxbridge on agy; user may type /nxbridge on agy in Claude)"),code);
    assert.doesNotMatch(agyRecoveryBlockedNotice(code),/disable \+ re-enable/,code);
  }
  assert.match(AGY_REASONS.agy_recovery_active_tools!.zh,/工具在运行.*等它结束/);
  const offered=agyStatusText({state:'held',code:'agy_recovery_already_used',now:1,memberId:'member',retryIncidentId:'proof'})!;
  assert.match(offered.en,/recover_partner action=retry target_member_id=member incident_id=proof/);
  assert.doesNotMatch(offered.zh,/nxbridge on/);
  assert.equal(agyRecoveryBlockedNotice('agy_recovery_close_unverified'),
    "nxbridge: Gemini session reset failed after an unclear turn; msgs to it kept, not auto-replayed; reassign urgent work; tell the user only if Gemini is needed (fix = on user's word: set_enabled on, or nxbridge on agy; user may type /nxbridge on agy in Claude)");
  assert.equal(agyStatusText({state:'held',code:'agy_recovery_already_used',now:1})!.zh,
    'Gemini 暂停了：自动重置后又有一轮结果不明。发给它的消息先留着，等它重新连上就继续。要它马上继续，在 Claude 里输入 /nxbridge on agy（命令行用 nxbridge on agy）');
  assert.deepEqual(AGY_REASONS.agy_refusal,{en:'its model refused the msg',zh:'的模型拒绝处理这条消息'});
  assert.deepEqual(roomErrorText('agy_spend_cap'),{model:'Gemini prepaid balance or spend cap used up; check status before resending',user:'Gemini 的账号预付余额或消费额度用完了。'});
});

test('用户已发 on agy、等安全点时，暂停和恢复停放只把放行一句换成已收到，原因和消息结局不变',()=>{
  const now=1_000_000,row=pauseRow(now),pending={zh:'已收到你的 on 指令，等它手上的事做完就重置并继续',en:'re-arm requested by the user; applies once it is idle (running tool/turn finishes)'};
  assert.deepEqual(row(fail('agy_provider_error',{httpStatus:503}),pause('provider_error',4),{memberId:'g1',rearmPending:true}),{
    zh:`Gemini 连续 4 轮失败：模型服务暂时不可用（返回 503）；${UNSEEN.zh}。已暂停给它送消息，新消息先存着；${pending.zh}。`,
    en:`Gemini: 4 turns failed in a row: model service temporarily unavailable (503); ${UNSEEN.en}; paused, new msgs kept; ${pending.en}`});
  assert.equal(row(fail('agy_permission_denied',{phase:'open'}),pause('provider_error'),{rearmPending:true}).zh,`Gemini 没能启动：模型服务拒绝了请求（返回 403）；发给它的消息先存着；${pending.zh}。`);

  for(const [failure,providerPause] of [[fail('agy_provider_error',{httpStatus:503}),pause('provider_error',1,now+60_000)],[fail('agy_model_not_found'),pause('model_unavailable')],[fail('agy_login_required'),pause('auth_required')]] as const)
    assert.deepEqual(row(failure,providerPause,{memberId:'g1',rearmPending:true}),row(failure,providerPause),failure.code);
  assert.deepEqual(agyStatusText({state:'held',code:'agy_recovery_active_tools',now,rearmPending:true}),{
    en:`Gemini: last turn unclear and a tool is still running (reset waits for it); msgs kept; ${pending.en}`,
    zh:`Gemini 上一轮结果不明，还有工具在运行，等它结束后再重置：消息先保留，${pending.zh}`});
  for(const code of ['agy_previous_unresolved','agy_recovery_close_unverified']){
    const text=agyStatusText({state:'held',code,now,rearmPending:true,member:'测试成员',memberId:'g1',
      exit:{kind:'room',command:'nxbridge room leave --room r1 --member g1'}})!;
    assert.match(text.zh,/Gemini「测试成员」.*已收到你的重连请求.*确认后会自动重连并接着送/);
    assert.match(text.en,/Reconnection requested.*reconnect and resume delivery once confirmed/);
    assert.doesNotMatch(text.zh+text.en,/nxbridge (?:room leave|on)|退出房间/);
  }
  for(const code of ['agy_recovery_close_unsupported','agy_recovery_already_used','agy_recovery_config_unverified']){
    const text=agyStatusText({state:'held',code,now,rearmPending:true})!;
    assert.ok(text.zh.endsWith('：消息先保留，'+pending.zh),code);assert.ok(text.en.endsWith('; msgs kept; '+pending.en),code);
    assert.doesNotMatch(text.zh+text.en,/\/nxbridge on agy|重新连上|reconnects/,code);
  }

  for(const code of ['agy_recovery_resetting','agy_idle_unverified'])assert.deepEqual(agyStatusText({state:'held',code,now,rearmPending:true}),agyStatusText({state:'held',code,now}),code);

  const agy={state:'held',code:'agy_recovery_already_used',memberId:'g1',rearmPending:true};
  assert.ok(formatRoomStatus({...roomStatus,agy,native_requests:[]},now).split('\n')[3]!.endsWith('消息先保留，'+pending.zh+' · ID g1'));
});

test('发件人通知：带失败事实时说明这一轮失败和消息结局，拒答单独说明，没有事实时与原来一致',()=>{
  const tail='; check member status, then resend or reassign';
  assert.equal(deliveryHeldNotice({id:'m1',code:'agy_provider_error',failure:fail('agy_provider_error',{httpStatus:503})}),
    "nxbridge: Gemini's turn failed on msg m1 (model service temporarily unavailable (503)); outcome unknown; not auto-resent"+tail);
  assert.equal(deliveryHeldNotice({id:'m1',label:'gem',outcome:'contextObserved',failure:fail('agy_model_not_found',{model:'gemini-x'})}),
    "nxbridge: gem's turn failed on msg m1 (model 'gemini-x' unavailable on its model service (404)); it reached its context, but no completed work was verified; not auto-resent; it may still see it later; resend only if needed"+tail);
  for(const outcome of ['contextObserved','unknown'] as const)assert.equal(deliveryHeldNotice({id:'m1',outcome,failure:fail('agy_provider_error',{partial:true})}),
    "nxbridge: Gemini's turn failed on msg m1 (model request failed); stopped partway; work so far kept; rest not auto-resumed"+tail);
  assert.equal(deliveryHeldNotice({id:'m1',failure:fail('agy_turn_no_output')}),"nxbridge: Gemini's turn failed on msg m1 (last turn ended w/o any output; cause unknown); outcome unknown; not auto-resent"+tail);

  const refused="nxbridge: Gemini's model refused msg m1; not auto-resent; rephrase/split it or reassign";
  assert.equal(deliveryHeldNotice({id:'m1',code:'agy_refusal',outcome:'refused'}),refused);
  assert.equal(deliveryHeldNotice({id:'m1',outcome:'refused',failure:fail('agy_refusal')}),refused);

  assert.equal(deliveryHeldNotice({id:'m1',code:'agy_quota'}),'nxbridge: Gemini did not confirm msg m1 (out of quota; turn end unconfirmed; its work may be partial; not auto-replayed); original kept'+tail);
  assert.equal(deliveryHeldNotice({id:'m1',code:'agy_disconnected',outcome:'refused'}),"nxbridge: Gemini didn't take msg m1 (connection lost); original kept"+tail);
  for(const failure of [fail('agy_permission_denied'),fail('agy_spend_cap',{partial:true}),fail('agy_quota'),fail('agy_login_required')])
    assert.doesNotMatch(deliveryHeldNotice({id:'m1',outcome:'contextObserved',failure}),CJK,failure.code);
});

test('房间状态的 Gemini 行带上暂停说明，换模型命令用成员编号',()=>{
  const now=Date.now(),members=roomStatus.members;
  const agy={state:'held',code:'agy_model_not_found',memberId:'g1',turnFailure:{code:'agy_model_not_found',model:'gemini-x',partial:false,at:now},
    providerPause:{kind:'model_unavailable',attempts:1,configFingerprint:'f',observedAt:now},recommendedModel:'gemini-4-neon'};
  const line=formatRoomStatus({...roomStatus,agy,native_requests:[]},now).split('\n')[3]!;
  assert.equal(line,`成员（后台）：Gemini · 离线 · Gemini 上一轮失败：模型「gemini-x」在当前模型服务上不可用（返回 404）；${UNSEEN.zh}。已暂停给它送消息，新消息先存着；换成能用的模型就会继续：nxbridge partner-profile agy --member g1 --model gemini-4-neon · ID g1`);

  assert.match(formatGlobalRoomRows([{members,agy:{...agy,memberId:undefined}}],[],now)[0]!,/--member g1 --model gemini-4-neon · ID g1/);

  const ready=members.map(member=>member.member_id==='g1'?{...member,state:'ready'}:member),
    released={state:'held',code:'agy_provider_error',nextAt:now-1,memberId:'g1',turnFailure:{code:'agy_provider_error',httpStatus:503,partial:false,at:now-60_000},
      providerPause:{kind:'provider_error',attempts:2,resumeAt:now-1,configFingerprint:'f',observedAt:now-60_000}};
  assert.equal(formatRoomStatus({...roomStatus,members:ready,agy:released,native_requests:[]},now).split('\n')[3],
    formatRoomStatus({...roomStatus,members:ready,agy:{state:'ready',memberId:'g1'},native_requests:[]},now).split('\n')[3]);
});

test('权限请求写成动作加要点，从不显示原始 JSON',()=>{
  const call={toolCallId:'t1',title:'Shell: npm test',kind:'execute',rawInput:{command:'npm test',cwd:'C:\\work\\nxbridge'},locations:[]};
  assert.deepEqual(permissionSummary(call),{title:'运行命令',detail:'npm test\n目录：C:\\work\\nxbridge\n说明：Shell: npm test'});
  assert.equal(permissionMessage('Gemini',call),'Gemini 想运行命令：npm test\n目录：C:\\work\\nxbridge\n说明：Shell: npm test');
  const edit=permissionSummary({kind:'edit',title:'Edit a.ts',locations:[{path:'src/a.ts'},{path:'src/b.ts'},{path:'src/c.ts'},{path:'src/d.ts'}],rawInput:{old_string:'{"x":1}',new_string:'y'}});
  assert.equal(edit.title,'修改文件');
  assert.equal(edit.detail,'src/a.ts、src/b.ts、src/c.ts 等 4 个\n说明：Edit a.ts');
  const odd=permissionSummary({kind:'mystery',rawInput:{nested:{deep:[1,2,3]},flag:true}});
  assert.deepEqual(odd,{title:'执行一项操作',detail:'参数：nested、flag'});
  assert.doesNotMatch(odd.detail,/[{}[\]]/);
  const long=permissionSummary({kind:'execute',rawInput:{command:'echo '+'x'.repeat(500)+'\nrm -rf tmp'}});
  assert.ok([...long.detail].length<=200);assert.match(long.detail,/…$/);
  assert.equal(clip('a\nb\u0007c'),'a ↵ b c');

  assert.deepEqual(permissionSummary({}),{title:'执行一项操作',detail:''});
  assert.deepEqual(permissionSummary('not an object'),{title:'执行一项操作',detail:''});
  assert.equal(permissionMessage('Gemini',{title:'Write report.md'}),'Gemini 想执行一项操作：Write report.md');
  assert.equal(permissionMessage('Gemini',null),'Gemini 想执行一项操作');
});

test('权限选项保留宿主原名并附中文种类，标签唯一',()=>{
  assert.equal(optionLabelZh('allow_once','Allow'),'Allow（允许这一次）');
  assert.equal(optionLabelZh('reject_always','Never'),'Never（以后都不允许）');
  assert.equal(optionLabelZh('allow_always',''),'以后都允许');
  assert.equal(optionLabelZh('custom','Allow for session'),'Allow for session');
  assert.equal(optionLabelZh(undefined,''),'其他选项');
  const labels=permissionOptionLabels([{kind:'allow_once',name:'Allow'},{kind:'allow_once',name:'Allow in dir'},{kind:'reject_once',name:'Deny'}]);
  assert.deepEqual(labels,['Allow（允许这一次）','Allow in dir（允许这一次）','Deny（这次不允许）']);
  assert.deepEqual(permissionOptionLabels([{kind:'allow_once',name:'OK'},{kind:'allow_once',name:'OK'}]),['OK（允许这一次） 1','OK（允许这一次） 2']);
  assert.equal(new Set(permissionOptionLabels([{kind:'x',name:'A'},{kind:'y',name:'A'}])).size,2);
  for(const label of labels)assert.doesNotMatch(label,/allow_once|reject_once/);
  assert.equal(PERMISSION_FIELD_TITLE,'你的决定');
});

const roomStatus={self:{id:'c1'},room:{kind:'room',paused:false},self_member_id:'c1',
  members:[{member_id:'x1',name:'Codex',host:'codex',state:'busy',enabled:true},{member_id:'c1',name:'Claude',host:'claude',state:'ready',enabled:true},
    {member_id:'g1',name:'Gemini',host:'agy',user_window:'background',state:'offline',enabled:true}],
  agy:{state:'offline',code:'agy_quota',nextAt:Date.now()+120_000,memberId:'g1'},
  native_requests:[{request_id:'r1',kind:'permission',expires_at:Date.now()+60_000,claimed:false,label:'Gemini'}]};

test('Gemini 只按已知的窗口状态标注前后台',()=>{
  const line=(user_window:string)=>formatRoomStatus({...roomStatus,agy:undefined,
    members:[{...roomStatus.members[2]!,user_window}]}).split('\n')[1];
  assert.match(line('here')!,/^成员（窗口）：Gemini/);
  assert.match(line('unknown')!,/^成员：Gemini/);
});

test('房间和全局状态显示当前 ACP 进度，静默后提示多久没有更新',()=>{
  const now=1_000_000,agy={state:'busy',memberId:'g1',progress:{kind:'response' as const,at:now-59_999}};
  const members=roomStatus.members.map(member=>member.member_id==='g1'?{...member,state:'busy'}:member);
  const status={...roomStatus,members,agy};
  assert.match(formatRoomStatus(status,now),/成员（后台）：Gemini · 工作中 · Gemini：正在写回复（59 秒前） · ID g1/);
  assert.match(formatGlobalRoomRows([{members,agy}],[],now)[0]!,/Gemini：正在写回复（59 秒前）/);
  assert.match(formatRoomStatus(status,now+1),/Gemini：已 1 分钟没有新进度/);
  assert.match(agyStatusText({...agy,now:now+60_001})!.en,/no new progress for 2 min$/);
  assert.match(agyStatusText({...agy,now:now+540_001})!.en,/no new progress for 10 min; turn still running; nxbridge keeps waiting, no auto-reset/);
  assert.doesNotMatch(agyStatusText({...agy,now:now+540_001})!.en,/off agy/);
  assert.equal(agyStatusText({...agy,now,progress:{kind:'submitted',at:now}})!.zh,'Gemini：正在处理，还没有进度');
  assert.equal(agyStatusText({...agy,now,progress:{kind:'submitted',at:now-60_000}})!.zh,'Gemini：已 1 分钟没有新进度');
  assert.equal(agyStatusText({...agy,now,progress:{kind:'submitted',at:now-600_000}})!.zh,'Gemini：已经 10 分钟没有新进度。这一轮还在运行，nxbridge 会继续等，不会自动打断。');
  assert.equal(agyStatusText({...agy,now,progress:{kind:'thinking',at:now-2000}})!.zh,'Gemini：正在思考（2 秒前）');
  assert.equal(agyStatusText({...agy,now,progress:{kind:'tool',at:now-1000}})!.zh,'Gemini：正在使用工具（1 秒前）');
  assert.match(agyStatusText({...agy,state:'waiting_user',now})!.zh,/在等你确认一个请求/);
});

test('后台 Claude 五分钟未确认时，配对和房间都交代核对进度，不引导重复启动',()=>{
  const member={member_id:'c',name:'Claude',address:'claude',host:'claude',state:'offline',enabled:true} as const;
  for(const [code,detail] of [
    ['claude_creation_no_receipt',/这台机器上也缺少.*晚到的确认/],
    ['claude_creation_unverified',/运行中的进程.*继续核对/],
  ] as const){
    const room=launchFailureText(code,'r',member)!;
    const pair=projectStatus({room:{id:'p',kind:'pair',paused:false},members:[{...member,launchFailure:{code}}]}).problems[0]!;
    assert.equal(pair.zh,room.zh);
    assert.match(room.zh,/启动确认.*要它做的事都留着.*晚到的确认.*不会重复启动/);
    assert.match(room.en,/late confirmation without starting another session/);
    assert.doesNotMatch(room.zh+room.en,/5 分钟|five minutes/i);
    assert.match(room.zh,detail);
    assert.doesNotMatch(room.en,CJK);
    assert.doesNotMatch(pair.zh+pair.en,/nxbridge (?:open|room resume)/);
  }
});

test('新成员没启动或在等待时写出已知原因，未知原因保留代码且不指回诊断',()=>{
  const codes=['formation_origin_changed','formation_origin_disabled','formation_activation_held','formation_permission_changed','autonomous_policy_unavailable','session_unverified'];
  for(const code of codes){
    const text=launchFailureText(code)!;
    assert.doesNotMatch(text.en,/\p{Script=Han}/u,code);assert.match(text.zh,/\p{Script=Han}/u,code);
    assert.doesNotMatch(text.zh,/聊天室/,code);assert.ok(!text.en.startsWith('unavailable ('),code);
  }
  assert.match(launchFailureText('session_unverified')!.zh,/不会另建一个/);
  assert.match(launchFailureText('autonomous_policy_unavailable','r-real')!.en,/retries with backoff/);
  assert.doesNotMatch(launchFailureText('autonomous_policy_unavailable')!.en,/retries/);
  for(const copy of [launchFailureText('autonomous_policy_unavailable','r-real'),launchFailureText('session_unverified','r-real'),roomErrorText('formation_launch_pending',{room_id:'r-real'})])
    assert.doesNotMatch(JSON.stringify(copy),/room resume|nxbridge status/);
  const verdict=buildDoctorVerdict({bridge:{rooms:[{id:'r-real',kind:'room',members:[{member_id:'x'}]}]},processes:{native:[{peerId:'x',phase:'intent'}]}});
  const intent=verdict.issues.find(issue=>issue.code==='native_launch_intent')!;
  assert.match(intent.en,/native registration or verified exit/);assert.equal(intent.command,undefined);
  assert.doesNotMatch(launchFailureText('formation_origin_changed')!.en,/resume/);
  for(const code of ['launch_probe_unavailable','claude_launch_unverified','claude_start_pending','claude_release_unresolved','process_identity_unknown','autonomous_policy_unavailable']){
    const text=launchFailureText(code)!;
    assert.doesNotMatch(text.en+text.zh,/nxbridge (?:doctor|pair)/,code);
  }
  assert.match(launchFailureText('launch_probe_unavailable')!.en,/--version/);
  for(const [code,cause] of [
    ['claude_release_unresolved',/不再自动重试.*要换一个能用的 Claude：先让这个后台 Claude/],
    ['claude_creation_exhausted',/连着两次.*已停止自动尝试.*要换一个：先让它/],
  ] as const){
    const member={member_id:'c-real',host:'claude',name:'Claude',address:'claude',state:'offline',enabled:true,launchFailure:{code}} as const;
    const room=launchFailureText(code,'r-real',member)!;
    assert.match(room.zh,cause);
    assert.match(room.zh,/退出房间（还没送给它的消息会作废，聊天记录保留），再加一个新的 Claude 成员。命令：nxbridge room leave --room r-real --member c-real$/);
    const pair=projectStatus({room:{id:'p',kind:'pair',paused:false},members:[member]}).problems[0]!;
    assert.match(pair.zh,/先解除配对（还没发出的消息会作废，聊天记录保留），再选一个新的 Claude 搭档。命令：nxbridge unpair --member c-real$/);
    assert.doesNotMatch(pair.zh+pair.en,/退出房间|room leave/);
    assert.doesNotMatch(room.zh+room.en,/解除配对|unpair/);
    for(const copy of [pair,room]){
      const legacy=buildDoctorVerdict({status:{room:copy===pair?{id:'p',kind:'pair'}:{id:'r-real',kind:'room'},
        members:[{...member,launchFailure:{code,message:'旧诊断'}}]}},{current:true});
      assert.ok(legacy.issues.some(issue=>issue.code===code&&issue.zh.endsWith(copy.zh)));
      assert.doesNotMatch(copy.en,CJK);
      assert.match(copy.en,/unsent messages.*history kept.*--member c-real$/);
      assert.doesNotMatch(copy.zh+copy.en,/claude agents|nxbridge (?:doctor|status|room resume|open)/);
    }
    assert.doesNotMatch(launchFailureText(code)!.zh,/命令：|退出房间|解除配对/);
  }
  const codexRoom=launchFailureText('process_identity_unknown','r-real',{member_id:'x-real',host:'codex'})!;
  assert.match(codexRoom.zh,/room leave.*新的 Codex 成员/);
  assert.doesNotMatch(launchFailureText('process_identity_unknown',undefined,{member_id:'g',host:'agy'})!.zh,/open agy/);
  for(const code of ['formation_launch_failed','bootstrap_policy_unsupported','new_code']){
    const copy={en:`Launch did not complete (${code}).`,zh:'暂时没有启动成功。'};
    assert.deepEqual(launchFailureText(code),copy);
    const member={host:'codex' as const,owner:'nxbridge' as const,state:'offline' as const,enabled:true,member_id:'target',name:'后台',address:'target',launch_failure:{code}};
    const {problems}=projectStatus({members:[member]});
    for(const verdict of [buildDoctorVerdict({bridge:{problems}}),buildDoctorVerdict({problems},{current:true})]){
      const issue=verdict.issues.find(item=>item.code==='member_problem');
      assert.equal(issue?.en,copy.en);
      assert.ok(issue?.zh.endsWith(copy.zh));
    }
  }
  assert.equal(launchFailureText(undefined),undefined);
  const status={...roomStatus,room:{kind:'room',id:'r-99',paused:false},members:roomStatus.members.map(member=>member.member_id==='x1'?{...member,state:'offline',launch_failure:{code:'autonomous_policy_unavailable'}}:member)};
  assert.equal(formatRoomStatus(status).split(String.fromCharCode(10))[2],'成员：Codex · 离线 · 没有启动：Codex 不接受后台运行设置。请核对管理策略或更新 Codex。房间启用期间，nxbridge 会按原设置自动重试，保留原成员和原任务。 · ID x1');
});

test('房间的 nxbridge status：本窗口在前，Gemini 带原因，列出待确认请求',()=>{
  const text=formatStatus(roomStatus);
  assert.equal(text,formatRoomStatus(roomStatus));
  const lines=text.split('\n');
  assert.equal(lines[0],'房间（3 人）');
  assert.equal(lines[1],'本窗口：Claude · 就绪 · ID c1');
  assert.equal(lines[2],'成员：Codex · 工作中 · ID x1');
  assert.match(lines[3]!,/^成员（后台）：Gemini · 离线 · Gemini 的额度暂时用完了；发给它的消息先保存着，nxbridge 约 2 分钟后自动重试 · ID g1$/);
  assert.equal(lines[4],'Gemini 有 1 个请求等你在本窗口确认');
  assert.doesNotMatch(text,/聊天室/);
  assert.match(formatRoomStatus({...roomStatus,room:{kind:'room',id:'r-42',paused:true}}),/^房间（3 人 · r-42） · 已暂停（运行 nxbridge room resume --room r-42 恢复）/);
  assert.match(formatGlobalRoomRows([{id:'r-42',kind:'room',paused:true,members:roomStatus.members}])[0]!,/房间 1（r-42） · 已暂停（恢复：nxbridge room resume --room r-42）/);
  assert.match(agyEnrollmentStatusText([{name:'Claude',host:'claude'}]).zh,/你不用做什么/);
  const codexEnroll=agyEnrollmentStatusText([{name:'Codex',host:'codex'}]);
  assert.match(codexEnroll.zh,/该 Codex 窗口重开、新会话或压缩上下文后换上/);
  assert.doesNotMatch(codexEnroll.zh,/你不用做什么/);
  assert.doesNotMatch(codexEnroll.en,/nothing to do/);

  const ownedEnroll=agyEnrollmentStatusText([{name:'Codex',host:'codex',owner:'nxbridge'}]);
  assert.match(ownedEnroll.zh,/这个后台 Codex 重启后换上/);assert.doesNotMatch(ownedEnroll.zh,/窗口重开|你不用做什么/);
  const restartEnroll=agyEnrollmentStatusText([{name:'Codex',host:'codex',owner:'nxbridge',rules_restart:true,rules_automatic:true}]);
  assert.match(restartEnroll.zh,/nxbridge 会在它空闲时自动重启换上.*你不用做什么/);assert.match(restartEnroll.en,/restarts it at idle.*nothing to do/);
  const autoEnroll=agyEnrollmentStatusText([{name:'Codex',host:'codex',owner:'nxbridge',rules_automatic:true}]);
  assert.match(autoEnroll.zh,/Codex（nxbridge 正在自动换上）。在这之前房间照常工作，你不用做什么。$/);assert.doesNotMatch(autoEnroll.zh+autoEnroll.en,/重启|restart/);
  assert.match(autoEnroll.en,/applying them automatically.*nothing to do$/);
  assert.match(formatRoomStatus({...roomStatus,members:[{member_id:'x9',name:'reviewer',host:'codex',state:'ready'}]}),/成员：reviewer（Codex） · 就绪/);
  assert.deepEqual(nativeRequestLines([{kind:'form',expires_at:1}],2),[]);
  assert.deepEqual(nativeRequestLines([{kind:'form'}],2),['房间成员 有 1 个请求等你在本窗口确认']);
});

test('推荐的模型或推理强度不可用时，成员行写明已沿用当前设置',()=>{
  const line=(fields:string[],model?:string)=>formatRoomStatus({...roomStatus,agy:undefined,native_requests:[],
    members:[{member_id:'g1',name:'Gemini',host:'agy',user_window:'background',state:'ready',enabled:true,...(model?{model}:{}),unavailable_recommendations:fields}]}).split(String.fromCharCode(10))[1];
  assert.equal(line(['model'],'gemini-3-flash'),'成员（后台）：Gemini · 就绪 · 没有可用的推荐模型，沿用当前设置（gemini-3-flash） · ID g1');
  assert.equal(line(['effort']),'成员（后台）：Gemini · 就绪 · 没有可用的推荐推理强度，沿用当前设置 · ID g1');
  assert.equal(line(['effort'],'gemini-3-flash'),'成员（后台）：Gemini · 就绪 · 没有可用的推荐推理强度，沿用当前设置 · ID g1','只缺推理强度时不写模型名');
  assert.equal(line(['model','effort'],'gemini-3-flash'),'成员（后台）：Gemini · 就绪 · 没有可用的推荐模型和推理强度，沿用当前设置（gemini-3-flash） · ID g1');
  assert.equal(line([]),'成员（后台）：Gemini · 就绪 · ID g1');
  const rooms=[{id:'r1',kind:'room',paused:false,members:[{member_id:'g1',name:'Gemini',host:'agy',user_window:'background',state:'ready',unavailable_recommendations:['model']}]}];
  assert.match(formatGlobalRoomRows(rooms)[0]!,/成员（后台）：Gemini · 就绪 · 没有可用的推荐模型，沿用当前设置 · ID g1$/);
});

test('要用户定的问题：状态写明转到了哪个窗口，或因为确定不了用户窗口先保存着；过期的不列',()=>{
  const now=1_000_000,members=[{member_id:'c1',name:'Claude',host:'claude',state:'ready'},{member_id:'x1',name:'Codex',host:'codex',state:'ready'}];
  const iso=(ms:number)=>new Date(ms).toISOString();
  const views=[{user_routing:{state:'routed',member_id:'x1'},expires_at:iso(now+60_000)},{user_routing:{state:'routed',member_id:'c1'},expires_at:iso(now+60_000)},
    {user_routing:{state:'held',same_window:true},expires_at:iso(now+480_000)},{user_routing:{state:'held'},expires_at:iso(now+600_000)},{user_routing:{state:'held'},expires_at:iso(now-1)},{}];
  assert.deepEqual(questionRoutingLines(views,members,now,'c1'),['1 个要你决定的问题已转到 Codex，请在那个窗口里回答','1 个要你决定的问题在本窗口等你回答',
    '问题已保存，你回到那个窗口时再问（约 8 分钟后过期）','问题已保存，暂未发送。请在继续对话的窗口重新提出（约 10 分钟后过期）']);
  assert.deepEqual(questionRoutingLines([{userRouting:{state:'routed',origin:{peerId:'x1'}},expiresAt:now+60_000}],members,now),['1 个要你决定的问题已转到 Codex，请在那个窗口里回答']);
  assert.deepEqual(questionRoutingLines(undefined,members,now),[]);
  const richForm={user_routing:{state:'routed',member_id:'c1',tool_only:true},expires_at:iso(now+60_000)};
  assert.deepEqual(questionRoutingLines([richForm],members,now,'c1'),['有问题需要你决定，已保存。在这个窗口里发一句话（比如“继续”），就会弹出完整的问题。']);
  assert.deepEqual(questionRoutingLines([richForm],members,now,'x1'),['有问题需要你决定，已保存。在 Claude 窗口里发一句话（比如“继续”），就会弹出完整的问题。']);
  const capabilityLines=questionRoutingLines([
    {user_routing:{state:'held',member_id:'c1',reason:'window_form_unavailable',surface:'claude',tool_only:true},expires_at:iso(now+60_000)},
    {user_routing:{state:'routed',member_id:'x1',reason:'window_form_unavailable',surface:'mcp',plain_text_relay:true},expires_at:iso(now+60_000)},
    {user_routing:{state:'held',member_id:'c1',reason:'form_shape_unsupported'},expires_at:iso(now+60_000)},
  ],members,now,'c1');
  assert.equal(capabilityLines.length,2);
  assert.match(capabilityLines[0]!,/本窗口.*\/reload-plugins.*再发一句话/);
  assert.match(capabilityLines[1]!,/Codex.*已请它在你下次和它说话时直接问你/);
  const modLine=(mod:string|undefined,member_id:string,tool_only=false,manual_reload?:boolean)=>questionRoutingLines([{user_routing:{state:'held',member_id,reason:'window_form_unavailable',surface:'claude',tool_only,manual_reload,...(mod?{mod}:{})},expires_at:iso(now+60_000)}],members,now,'c1')[0];
  assert.equal(modLine('stale','x1'),'有 1 个要你决定的问题在等 Codex：那个窗口的 nxbridge 插件版本旧了，表单弹不出来。支持自动重载时，插件会在空闲时尝试更新。表单恢复后，问题会自动弹出（约 1 分钟后过期）');
  assert.equal(modLine('stale','c1',true),'有 1 个要你决定的问题：本窗口的 nxbridge 插件版本旧了，表单弹不出来。支持自动重载时，插件会在空闲时尝试更新。表单恢复后，再发一句话（比如“继续”），就会弹出完整的问题（约 1 分钟后过期）');
  assert.equal(modLine('stale','x1',true),'有 1 个要你决定的问题在等 Codex：那个窗口的 nxbridge 插件版本旧了，表单弹不出来。支持自动重载时，插件会在空闲时尝试更新。表单恢复后，在那个窗口发一句话（比如“继续”），就会弹出完整的问题（约 1 分钟后过期）');
  assert.equal(modLine('loaded','x1'),'有 1 个要你决定的问题在等 Codex：那个窗口暂时弹不出问题表单，能弹出时会自动弹出（约 1 分钟后过期）');
  assert.equal(modLine('loaded','c1',true),'有 1 个要你决定的问题：本窗口暂时弹不出问题表单，能弹出时会提示你（约 1 分钟后过期）');
  assert.equal(modLine('missing','x1'),modLine(undefined,'x1'));
  assert.match(modLine('missing','x1')!,/那个窗口的 nxbridge 插件没加载.*若那个窗口支持手动重载.*\/reload-plugins.*表单恢复后，问题会自动弹出/);
  assert.match(modLine('missing','x1',false,true)!,/可在那个窗口空闲时输入 \/reload-plugins/);
  const unsupported=modLine('missing','c1',false,false)!;
  assert.doesNotMatch(unsupported,/reload-plugins|重开/);
  assert.match(unsupported,/本窗口不支持手动重载，这个会话下次启动时加载新版插件/);
  assert.equal(questionRoutingLines([{userRouting:{state:'held',origin:{peerId:'c1'},reason:'window_form_unavailable',surface:'claude',mod:'missing',manualReload:false},expiresAt:now+60_000}],members,now,'c1')[0],unsupported);
  const feedback=(mod:'missing'|'stale'|'loaded'|undefined,toolOnly=false,manualReload?:boolean)=>userQuestionFeedback('window_form_unavailable',now+60_000,false,{surface:'claude',toolOnly,manualReload,...(mod?{mod}:{})});
  assert.match(feedback('stale').user_text,/插件版本旧了.*支持自动重载时.*空闲时尝试更新.*表单恢复后，问题会自动弹出/);
  assert.match(feedback('stale',true).user_text,/空闲时尝试更新.*在那个窗口发一句话.*就会弹出完整的问题/);
  assert.match(feedback('stale').model_text,/outdated.*If supported, automatic reload is attempted when idle/);
  assert.match(feedback('loaded').user_text,/暂时弹不出问题表单，能弹出时会自动弹出/);
  assert.doesNotMatch(feedback('loaded').user_text,/reload-plugins/);
  assert.match(feedback('missing',true).user_text,/nxbridge 插件没加载.*若那个窗口支持手动重载.*\/reload-plugins.*在那个窗口发一句话/);
  assert.doesNotMatch(feedback('missing',true,false).user_text,/reload-plugins|重开/);
  assert.deepEqual(feedback(undefined),feedback('missing'));
  const lines=formatRoomStatus({...roomStatus,agy:undefined,native_requests:[],questions:[{user_routing:{state:'held'},expires_at:iso(Date.now()+120_000)}]}).split(String.fromCharCode(10));
  assert.match(lines.at(-1)!,/^问题已保存，暂未发送。/);
  const rooms=[{id:'r1',kind:'room',paused:false,members,questions:[{userRouting:{state:'routed',origin:{peerId:'c1'}},expiresAt:Date.now()+60_000}]}];
  assert.match(formatGlobalRoomRows(rooms)[0]!,/1 个要你决定的问题已转到 Claude，请在那个窗口里回答$/);
});

test('全局状态：房间段落接在配对后，成员不计入未加入的主窗口，空状态提示终端组房间命令',()=>{
  const peers=[{id:'c1',name:'Claude',host:'claude',kind:'root',sessionId:'s1',cwd:'C:\\work\\p',state:'ready'},{id:'x1',name:'Codex',host:'codex',kind:'root',sessionId:'s2',cwd:'C:\\work\\p',state:'busy'},
    {id:'g1',name:'Gemini',host:'agy',kind:'root',sessionId:'s3',cwd:'C:\\work\\p',state:'offline'}];
  const base={pairs:[],peers,messages:[],questions:[],capabilities:{}};
  assert.equal(formatGlobalStatus(base),'暂无房间或配对。\n未加入房间的主窗口：3；在终端组房间：nxbridge room form --member <成员 ID>；完整记录：nxbridge status --json\n');
  const rooms=[{id:'r1',kind:'room',paused:false,members:roomStatus.members,agy:roomStatus.agy}];
  const text=formatGlobalStatus({...base,rooms});
  assert.match(text,/^房间 1（r1） · C:\\work\\p\n成员：Codex · 工作中 · ID x1\n成员：Claude · 就绪 · ID c1\n成员（后台）：Gemini · 离线 · Gemini 的额度暂时用完了/);
  assert.match(text,/未加入房间的主窗口：0；/);
  assert.deepEqual(formatGlobalRoomRows(undefined),[]);
});

test('配对带 problems 时状态类说明只按后台投影显示（含全局状态）；不带时照旧逐项显示',()=>{
  const self={id:'c1',name:'Claude',host:'claude',state:'ready',cwd:'C:/work/p'};
  const partner={id:'x1',name:'Codex',host:'codex',state:'offline',cwd:'C:/work/p',health:{state:'silent',progressEvidence:false},delivery_wait:{message:'旧的等待说明'},hosting:{history_recovery:{fragments:1}}};
  const legacy=formatStatus({paired:true,paused:true,self,partner,pending:0,questions:[]});
  assert.match(legacy,/配对已暂停/);assert.match(legacy,/旧的等待说明/);assert.match(legacy,/进度暂时无法观测/);
  assert.match(legacy,/会话记录里有一段/);
  const history=projectStatus({room:{id:'p',kind:'pair',paused:false},members:[
    {member_id:partner.id,name:partner.name,host:'codex',address:'codex',enabled:true,state:'ready',hosting:partner.hosting},
  ]}).problems;
  assert.equal(history.filter(p=>p.code==='history_recovery').length,1);
  const problems=[{member_id:'x1',owner:'auto',zh:'断线后正在重新接上（已 7 分钟；每 30 秒自动重试）',en:'x'},{owner:'auto',zh:'不该显示',en:'y',quiet:true},...history];
  const projected=formatStatus({paired:true,paused:true,self,partner,pending:0,questions:[],problems});
  assert.doesNotMatch(projected,/配对已暂停|旧的等待说明|进度暂时无法观测|不该显示/);
  assert.match(projected,/^已配对\n/);
  assert.match(projected,/^Codex：断线后正在重新接上/m);

  assert.equal(projected.match(/恢复时跳过了 1 段/g)?.length,1);
  assert.doesNotMatch(projected,/会话记录里有一段|ID x1/);
  assert.match(projected,/待处理消息：0；待处理问题：0/);

  assert.match(formatStatus({paired:false,self,problems:[{member_id:'c1',owner:'user',zh:'要你选：x',en:'x'}]}),/^Claude：要你选：x$/m);
  const global=formatGlobalStatus({pairs:[{id:'p',claude:'c1',codex:'x1',paused:true,problems}],peers:[self,partner],messages:[],questions:[],capabilities:{}});
  assert.match(global,/^Codex：断线后正在重新接上/m);
  assert.equal(global.match(/恢复时跳过了 1 段/g)?.length,1);
  assert.doesNotMatch(global,/配对已暂停|旧的等待说明|不该显示/);
});

test('配对和房间状态各显示一次后台给出的 Gemini 纳入说明',()=>{
  const agy_enrollment={state:'waiting_rules',status_text:{zh:'等待规则采纳，暂时无需操作。',en:'Waiting for rule adoption.'}};
  const claude={id:'c1',name:'Claude',host:'claude',cwd:'C:\\work\\p',state:'ready'};
  const codex={id:'x1',name:'Codex',host:'codex',state:'ready'};
  const base={peers:[claude,codex],messages:[],questions:[]};
  const views=[
    formatStatus({paired:true,self:claude,partner:codex,pending:0,agy_enrollment}),
    formatGlobalStatus({...base,pairs:[{id:'pair',claude:'c1',codex:'x1',pending:0,agy_enrollment}]}),
    formatStatus({...roomStatus,agy_enrollment}),
    formatGlobalStatus({...base,rooms:[{id:'room',members:roomStatus.members,agy_enrollment}]}),
  ];
  for(const view of views){
    assert.equal(view.split('\n').filter(line=>line===agy_enrollment.status_text.zh).length,1);
    assert.ok(!view.includes(agy_enrollment.status_text.en));
  }
});

test('通知、回复提示、发信结果和工具说明都是简短英文',()=>{
  assert.equal(nativeRequestNotice({id:'r1',kind:'form',label:'Gemini'}),
    'nxbridge: Gemini needs the user (form request r1); call resolve_native_request with it before ending your turn; only the user answers it');
  assert.doesNotMatch(nativeRequestNotice({id:'r1',kind:'permission'}),/permission\|form/);
  assert.equal(roomReplyHint('claude','codex','0123456789'),'reply: nxbridge:codex#0123456789');
  assert.equal(roomReplyHint('codex','claude','01234567'),'reply: in_reply_to=01234567');
  assert.equal(roomReplyHint('agy','claude','01234567'),'reply: in_reply_to=01234567');
  assert.equal(roomSendResult({messageId:'m1',addressees:[],intent:'operator'}),'sent; topic new; to op; message_id=m1');
  assert.equal(roomSendResult({messageId:'m1',addressees:['codex','gemini'],broadcast:true}),'sent; topic new; to all; message_id=m1');
  assert.equal(roomSendResult({messageId:'m1',addressees:['gemini'],inReplyTo:'abcdef0123',topicId:'1234567890',replySource:'auto',
    unavailable:['Gemini: out of quota; msgs kept, auto-retry ~2m']}),
    'sent; topic 12345678; to gemini; re abcdef01 (owed); Gemini: out of quota; msgs kept, auto-retry ~2m; message_id=m1');
  assert.equal(roomSendResult({messageId:'m1',addressees:[],intent:'progress'}),'sent; topic new; to none; message_id=m1');
  assert.equal(deliveryHeldNotice({id:'m1',code:'agy_quota'}),'nxbridge: Gemini did not confirm msg m1 (out of quota; turn end unconfirmed; its work may be partial; not auto-replayed); original kept; check member status, then resend or reassign');
  assert.equal(deliveryHeldNotice({id:'m1',code:'agy_cancelled'}),'nxbridge: Gemini did not confirm msg m1 (cancelled its turn; outcome unknown, not auto-replayed; its work may be partial); original kept; check member status, then resend or reassign');
  assert.match(deliveryHeldNotice({id:'m1',code:'agy_stop_unverified',recoveryPossible:true}),/turn end unconfirmed; its work may be partial; not auto-replayed; its session may be reset before new work/);
  assert.equal(deliveryHeldNotice({id:'m1',code:'agy_refusal',outcome:'refused'}),"nxbridge: Gemini's model refused msg m1; not auto-resent; rephrase/split it or reassign");
  assert.deepEqual(roomErrorText('agy_cancelled'),{model:'Gemini cancelled its turn; outcome unknown, not auto-replayed; check status before resending',user:'Gemini 取消了这一轮，这条消息有没有处理过不确定，不会自动重发。'});
  assert.match(roomContextNotice('codex','cleared',{unanswered:['a']}),/cleared its context \(may lack earlier msgs\); open reply ids: a -> resend what it still needs$/);
  assert.equal(roomImagesLine(['a1','b2']),'[nxbridge images: img:a1, img:b2; originals via read_messages; forward w/ these refs]');
  assert.deepEqual(memberJoinedText(),{en:'nxbridge: Gemini joined the room; room rules apply'});
  assert.doesNotMatch(AGY_FIELD_DESCRIPTIONS.to,/op/);
  assert.match(ROOM_FIELD_DESCRIPTIONS.to,/"op"/);
  assert.doesNotMatch(AGY_TOOL_DESCRIPTIONS.send_message,/partner|"op"/);
  for(const text of [NATIVE_REQUEST_EXPIRED_MESSAGE,...Object.values(IMAGE_COPY),...Object.values(HOOK_DENY_REASONS),...Object.values(AGY_TOOL_DESCRIPTIONS),
    ...Object.values(ROOM_FIELD_DESCRIPTIONS)])assert.doesNotMatch(text,HAN);
});

test('按能触发代码的操作分类：图片类配对也可用，配对含义不同的只在房间替换，其余总是房间文字',()=>{
  for(const code of PAIR_VALID_CODES){
    assert.equal(roomCodeScope(code),'pair_valid',code);
    const text=roomErrorText(code)!;

    assert.doesNotMatch(text.model,/room|member|gemini/i,code);
    if(text.user)assert.doesNotMatch(text.user,/房间|成员|Gemini/,code);
  }
  for(const code of ROOM_CONTEXT_OVERRIDES)assert.equal(roomCodeScope(code),'room_context',code);

  for(const code of ['room_missing','composer_unverified','handoff_busy'])assert.equal(roomCodeScope(code),'room_context',code);
  for(const code of [...ROOM_ONLY_CODES,'room_required','room_invalid_roster','native_request_unavailable','unknown_room_member','agy_quota','agy_rpc_-32000','agy_room_changed'])
    assert.equal(roomCodeScope(code),'room_only',code);
  for(const code of ['invalid_reply','pair_exists','unknown_tool','agy_claim_changed','image_ref_unavailable'])assert.equal(roomCodeScope(code),undefined,code);

  for(const code of roomErrorCodes())assert.ok(roomCodeScope(code),code);
  const all=[...PAIR_VALID_CODES,...ROOM_CONTEXT_OVERRIDES,...ROOM_ONLY_CODES];
  assert.equal(new Set(all).size,all.length);
});

test('短入口只引用独立常量时不带进错误表',async()=>{
  const dir=fileURLToPath(new URL('../integration/',import.meta.url));
  const bundle=async(names:string)=>(await build({stdin:{contents:`export {${names}} from './room-copy.js';`,resolveDir:dir,loader:'js'},bundle:true,write:false,format:'esm',platform:'node',treeShaking:true,logLevel:'silent'})).outputFiles[0]!.text;
  for(const names of ['AGY_UNKNOWN_TOOL_MESSAGE','formatRoomStatus,formatGlobalRoomRows,roomMemberIds']){
    const text=await bundle(names);
    assert.doesNotMatch(text,/image too large to forward|pair-only command|roomErrorCodes/,names);
  }
  assert.match(await bundle('roomErrorText'),/image too large to forward/);
});

test('Phase 1: REC-1 恢复/托管步骤（含 auto-wait、holder_active 不误报暂停、防自指循环）与 /nxbridge ID/转前台',()=>{

  const pairBase={paired:true,self:{id:'c1',name:'Claude',host:'claude',owner:'user',state:'ready'},pending:0,questions:[]};
  const blockedText=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'nxbridge',state:'offline',recovery:{state:'blocked',precondition:'workspace_untrusted',error:'目录未信任',user_step:'在 /p 打开一次 codex 接受信任'}}});
  assert.match(blockedText,/后台 Codex 自动恢复暂停：目录未信任/);
  assert.match(blockedText,/在 \/p 打开一次 codex 接受信任/);

  const autoWait=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'nxbridge',state:'offline',recovery:{state:'blocked',precondition:'owned_subscription_waiting',error:'等待重连'}}});
  assert.match(autoWait,/后台 Codex 正在等待自动恢复（等待重连），消息已保留/);
  assert.doesNotMatch(autoWait,/自动恢复暂停/);

  for(const precondition of ['session_busy','runtime_workload_active']){
    const busy=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'nxbridge',state:'offline',recovery:{state:'blocked',precondition,error:'原会话仍在工作，等待安全空闲后处理连接。'}}});
    assert.match(busy,/后台 Codex 正在等待自动恢复（原会话仍在工作，等待安全空闲后处理连接），消息已保留。/,precondition);assert.doesNotMatch(busy,/自动恢复暂停/,precondition);
  }

  const unknownSelfLoop=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'nxbridge',state:'offline',recovery:{state:'unknown',error:'启动结果不明',user_step:'运行 nxbridge status 核对上次启动结果；确认之前不要再次启动或恢复会话 s-9。不想等的话，运行 nxbridge unpair --member x1'}}});
  assert.match(unknownSelfLoop,/确认之前不要再次启动或恢复会话 s-9/);
  assert.match(unknownSelfLoop,/nxbridge unpair --member x1/);
  assert.doesNotMatch(unknownSelfLoop,/运行 nxbridge status 核对上次启动结果/);


  const hostingBlocked=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'user',state:'ready',hosting:{phase:'blocked',held_unsent:0,reason:'policy_verification_failed',user_step:'请在窗口改回原权限'}}});
  assert.match(hostingBlocked,/Codex 会话交接暂停：请在窗口改回原权限/);
  assert.doesNotMatch(hostingBlocked,/policy_verification_failed|后台 Codex/);

  const conflict=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'nxbridge',state:'ready',hosting:{phase:'blocked',held_unsent:0,reason:'session_conflict'}}});
  assert.match(conflict,/后台 Codex 会话交接暂停：同一个会话另有窗口或进程在用，消息先保留。/);assert.doesNotMatch(conflict,/session_conflict|自动重试/);
  const bare=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'nxbridge',state:'ready',hosting:{phase:'blocked',held_unsent:0}}});
  assert.match(bare,/后台 Codex 会话交接暂停，消息先保留。/);

  const hostingActive=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'user',state:'ready',hosting:{phase:'foreground',held_unsent:0,reason:'holder_active',user_step:'已记录后台托管选择，关闭该窗口后自动接回。'}}});
  assert.match(hostingActive,/已记录后台托管选择，关闭该窗口后自动接回。/);
  assert.doesNotMatch(hostingActive,/暂停|holder_active/);

  const roomWithRecovery=formatGlobalRoomRows(
    [{id:'r-rec',kind:'room',paused:false,members:[{member_id:'c1',name:'Claude',host:'claude',state:'ready',user_window:'here'},{member_id:'x1',name:'Codex',host:'codex',state:'offline'}]}],
    [{id:'c1',cwd:'C:\\work\\p',owner:'user',state:'ready'},{id:'x1',cwd:'C:\\work\\p',owner:'nxbridge',state:'offline',recovery:{state:'blocked',precondition:'trust_required',error:'hooks 未信任',user_step:'在 Codex 里运行 /hooks 信任 nxbridge'}}],
  )[0]!;
  assert.match(roomWithRecovery,/后台 Codex 自动恢复暂停：hooks 未信任/);
  assert.match(roomWithRecovery,/在 Codex 里运行 \/hooks 信任 nxbridge；信任后 nxbridge 会自动接着恢复/);
});


const local=(month:number,day:number,hour:number,minute:number,second=0)=>new Date(2026,month-1,day,hour,minute,second).getTime();
const quota=(extra:Partial<ProviderPauseView>={}):ProviderPauseView=>({kind:'quota',scope:'member',windowLabel:'5h',heldCount:3,resumeAt:local(12,11,15,45,30),...extra});

test('额度暂停状态：只按 resumeAt 说何时恢复投递，当天写时分、隔天带日期，久等附提前恢复的办法',()=>{
  const now=local(12,11,13,0),member={host:'codex' as const,id:'c9'};

  assert.deepEqual(providerPauseStatusText(quota(),{now}),{
    zh:'5 小时额度用完了；发来的 3 条消息先存着，约 15:46 起恢复投递。',
    en:'5h limit hit; 3 msgs held, delivery resumes ~15:46 local (in ~2h46m)'});

  assert.deepEqual(providerPauseStatusText(quota({heldCount:0}),{now,member}),{
    zh:'5 小时额度用完了；约 15:46 起恢复投递，在这之前发来的消息先存着。',
    en:'5h limit hit; msgs held, delivery resumes ~15:46 local (in ~2h46m)'});

  const weekly=quota({windowLabel:'weekly',resumeAt:local(12,18,9,19)});
  assert.equal(providerPauseStatusText(weekly,{now})!.zh,'每周额度用完了；发来的 3 条消息先存着，约 12月18日 09:19 起恢复投递。');
  assert.deepEqual(providerPauseStatusText(weekly,{now,member}),{
    zh:'每周额度用完了；发来的 3 条消息先存着，约 12月18日 09:19 起恢复投递。已经提前解决（比如升级了套餐）的话，运行 nxbridge on codex --member c9 可以马上恢复投递。',
    en:"weekly limit hit; 3 msgs held, delivery resumes ~12-18 09:19 local (in ~6d20h); fixed early -> on user's word resume now: nxbridge on codex --member c9"});
  assert.match(providerPauseStatusText(quota({resumeAt:local(12,12,9,19)}),{now})!.en,/~12-12 09:19 local \(in ~20h19m\)$/);

  assert.match(providerPauseStatusText(quota({scope:'account'}),{now})!.zh,/^所在账号的 5 小时额度用完了；/);
  assert.match(providerPauseStatusText(quota({scope:'account'}),{now})!.en,/^account 5h limit hit; /);
  const spend=providerPauseStatusText(quota({kind:'spend_cap',windowLabel:'spend_limit'}),{now,member:{host:'claude',id:'b2'}})!;
  assert.match(spend.zh,/^额外用量到了消费上限；.*比如调高了上限.*nxbridge on claude --member b2 可以马上恢复投递。$/);
  assert.match(spend.en,/^extra-usage spend cap hit; .*nxbridge on claude --member b2/);

  for(const windowLabel of ['individual','300m','seven_day_opus',undefined]){
    const text=providerPauseStatusText(quota({windowLabel,model:'gpt-9'}),{now})!;
    assert.match(text.zh,/^额度用完了；/);assert.match(text.en,/^usage limit hit; /);
    assert.doesNotMatch(text.zh+text.en,/individual|300m|seven_day|gpt-9/);
  }
  assert.match(providerPauseStatusText(quota({modelGroup:'Gemini Pro'}),{now})!.zh,/^Gemini Pro 这组模型的额度用完了；/);
  assert.match(providerPauseStatusText(quota({modelGroup:'Gemini Pro',scope:'account'}),{now})!.zh,/^所在账号的 Gemini Pro 这组模型的额度用完了；/);
  assert.match(providerPauseStatusText(quota({windowLabel:'weekly',scope:'account'}),{now})!.zh,/^所在账号的每周额度用完了；/);

  assert.equal(providerPauseStatusText(quota({resumeAt:undefined}),{now}),undefined);
  assert.equal(providerPauseStatusText(quota({resumeAt:now}),{now}),undefined);
  assert.equal(providerPauseStatusText(quota({kind:'provider_error'}),{now}),undefined);
  assert.equal(providerPauseStatusText(undefined,{now}),undefined);
  for(const text of [providerPauseStatusText(quota(),{now})!,providerPauseStatusText(weekly,{now,member})!]){
    assert.doesNotMatch(text.en,HAN);assert.doesNotMatch(text.zh,/它|继续干活|重做/);
  }
  assert.deepEqual(resumeClock(local(12,11,13,0,1),now),{zh:'13:01',en:'~13:01 local (in ~1m)'});
});

test('Gemini 额度按重置时间暂停：一小时以上写恢复时刻，另一组模型还有额度时说明可以换',()=>{
  const now=local(12,11,13,0),row=pauseRow(now);
  const reset=(extra:object={})=>({resetsAt:local(12,11,17,59),precision:'exact' as const,source:'agy_usage_cli',modelGroup:'Pro',...extra});
  const long:ProviderPause={...pause('quota',1,local(12,11,18,0)),reset:reset()};
  assert.deepEqual(row(fail('agy_quota'),long),{
    zh:'Gemini 的额度暂时用完了；发给它的消息先保存着，nxbridge 约 18:00 自动重试',
    en:'Gemini: out of quota; msgs kept, auto-retry ~18:00 local (in ~5h)'});

  assert.match(row(fail('agy_quota'),pause('quota',1,now+120_000)).zh,/约 2 分钟后自动重试$/);

  const alt:ProviderPause={...long,reset:reset({alternativeModels:['gemini-2-5-flash'],alternativeGroups:[{name:'Flash',remainingPct:80}]})};
  assert.deepEqual(row(fail('agy_quota',{profileSource:'recommended'}),alt),{
    zh:'Gemini 的额度暂时用完了；发给它的消息先保存着，nxbridge 约 18:00 自动重试；别的模型组还有额度（Flash 还剩 80%），换成那组的模型可以马上继续：nxbridge partner-profile agy --member g1 --model <模型名>',
    en:'Gemini: out of quota; msgs kept, auto-retry ~18:00 local (in ~5h); other model groups have quota (Flash 80% left); ask the user which model, then partner_profile(target_member_id="g1", model=<chosen>)'});
  assert.doesNotMatch(JSON.stringify(row(fail('agy_quota'),alt)),/gemini-2-5-flash|you may switch/);
  const two:ProviderPause={...long,reset:reset({alternativeModels:['m1','m2'],alternativeGroups:[{name:'A',remainingPct:5},{name:'B',remainingPct:90}]})};
  assert.match(row(fail('agy_quota'),two).zh,/；别的模型组还有额度（A 还剩 5%、B 还剩 90%），换成那组的模型可以马上继续：.*--model <模型名>$/);

  const noModels:ProviderPause={...long,reset:reset({alternativeGroups:[{name:'Flash',remainingPct:80}]})};
  assert.doesNotMatch(row(fail('agy_quota'),noModels).zh,/别的模型组/);
});

test('Gemini 定时恢复：只有登记了同会话核对才说会先核对再接着做，核对作废时如实说明剩下的不会自动接着做',()=>{
  const now=1_000_000,failure=fail('agy_provider_error',{httpStatus:503,partial:true}),p=pause('provider_error',1,now+60_000);
  const text=(review?:true)=>agyStatusText({state:'held',code:failure.code,nextAt:p.resumeAt,now,turnFailure:failure,providerPause:p,memberId:'g1',...(review?{providerReviewPending:review}:{})})!;
  assert.match(text(true).zh,/恢复后会先让它核对做到哪一步，再接着做/);assert.match(text(true).en,/on resume it checks progress, then continues/);
  assert.match(text().zh,/剩下的不会自动接着做/);assert.doesNotMatch(text().zh,/核对/);assert.match(text().en,/rest not auto-resumed/);
  const notice=(review?:true)=>deliveryHeldNotice({id:'m1',failure,resume:{at:now+60_000,now,...(review?{review}:{})}});
  assert.match(notice(true),/it checks progress, then continues; no resend needed$/);
  assert.match(notice(),/stopped partway; work so far kept; auto-resumes .*; rest not auto-resumed; after it resumes, resend only the unfinished part if still needed$/);
  assert.doesNotMatch(notice(),/checks progress/);
});
