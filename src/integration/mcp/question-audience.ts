import type {UserWindowOrigin} from '../../shared/native-user.js';
import {manualReloadAdvice} from '../mod/mod-capabilities.js';

export type UserQuestionDestination =
  | {mode:'inline';origin:UserWindowOrigin}
  | {mode:'forward';origin:UserWindowOrigin;waitForHuman?:true}
  | {mode:'held';reason:UserQuestionHold;origin?:UserWindowOrigin;inlineText?:true};

export type TaskUserProvenance =
  | {kind:'none'|'stale'|'ambiguous'|'unverified'}
  | {kind:'unique';origin:UserWindowOrigin};

export type QuestionPresentationIssue='form_shape_unsupported'|'window_form_unavailable';
export type UserQuestionHold='user_window_unavailable'|'user_turn_unverified'|'native_form_unavailable'|'native_form_interrupted'|'question_upgrade_required'|QuestionPresentationIssue;
export interface QuestionPresentationContext {surface?:'claude'|'mcp';toolOnly?:boolean;plainTextRelay?:boolean;mod?:'missing'|'stale'|'loaded';manualReload?:boolean;inline?:boolean}
export interface QuestionPresentation extends QuestionPresentationContext {surface:'claude'|'mcp';issue?:QuestionPresentationIssue}

export function claudeQuestionHint(self:boolean,mod?:string,toolOnly?:boolean,manualReload?:boolean){
  const window=self?'本窗口':'那个窗口';
  if(mod==='loaded')return window+'暂时弹不出问题表单，'+(toolOnly?'能弹出时会提示你':'能弹出时会自动弹出');
  const problem=mod==='stale'?window+'的 nxbridge 插件版本旧了，表单弹不出来。支持自动重载时，插件会在空闲时尝试更新。':
    window+'的 nxbridge 插件没加载，表单弹不出来。'+manualReloadAdvice(manualReload,window).zh;
  return problem+'表单恢复后，'+(toolOnly?(self?'再':'在那个窗口')+'发一句话（比如“继续”），就会弹出完整的问题':'问题会自动弹出');
}
export function userQuestionFeedback(reason:UserQuestionHold,deadline:number,resumeOnHuman=false,presentation:QuestionPresentationContext={}){
  if(resumeOnHuman)return{
    model_text:`held: shown in that window when the user is next there (until ${displayTimestamp(deadline)}). Keep working.`,
    user_text:`问题已保存，你回到那个窗口时再问（${displayTimestamp(deadline)}前有效）`,
  };
  if(presentation.plainTextRelay&&presentation.surface==='claude')return{
    model_text:"The question is saved for the user's Claude SDK window. Ask the user there on their next input and relay the actual answer with answer_question. Other members should wait for the answer message.",
    user_text:'问题已交给你所在的 Claude 窗口，等你继续对话时由它向你提问。',
  };
  if(presentation.plainTextRelay)return{
    model_text:"Saved for passive pickup by the member in the user's verified window. On the user's next input there, that member asks in plain text and relays the actual answer with answer_question. Do not choose for the user. Keep working; the answer arrives as a message.",
    user_text:`问题已保存：要回答的窗口显示不了问题表单，已请那个窗口的 AI 在你下次和它说话时直接问你（${displayTimestamp(deadline)}前有效）。`,
  };
  switch(reason){
    case 'user_window_unavailable':return{
      model_text:'not sent: no valid user window. Saved. Re-ask via the member the user talks to when one is back. Keep working.',
      user_text:'问题已保存，暂未发送。请在继续对话的窗口重新提出。',
    };
    case 'user_turn_unverified':return{
      model_text:'not sent: this turn was not verified as typed by the user in this window. Keep working. Ask the responsible member about engineering, or re-ask when the user returns.',
      user_text:'问题已保存。请在你正在使用的窗口重新提出。',
    };
    case 'native_form_unavailable':return{
      model_text:"not shown: this saved request has no verified native form destination. Ask the member in the user's conversation to present it in plain text, or re-ask through a verified user window. Do not ask the user to resubmit the request.",
      user_text:'问题已保存，但显示不了表单；需要提问的 AI 换种方式重新问。',
    };
    case 'form_shape_unsupported':return{
      model_text:"not shown: the native form cannot represent these questions without changing them. If you are in the user's window, ask in plain text in your reply; otherwise refit the question for the verified window. Do not choose for the user.",
      user_text:'这组问题的格式没法用表单显示，所以没有弹出。',
    };
    case 'window_form_unavailable':if(presentation.inline)return{
      model_text:"not shown: this window could not open the native form. You are in the user's window: ask the user in plain text in your reply. No user answer has been recorded.",
      user_text:'这个窗口没能弹出表单，AI 会直接在对话里问你。',
    };return presentation.surface==='claude'?{
      model_text:`held: the verified user's window cannot currently show forms. ${presentation.mod==='stale'?'The nxbridge plugin is outdated. If supported, automatic reload is attempted when idle. ':''}The saved question resumes if forms become available before the deadline${presentation.toolOnly?' and the user next types there':''}. Keep working. The answer arrives as a message.`,
      user_text:`问题已保存。${claudeQuestionHint(false,presentation.mod,presentation.toolOnly,presentation.manualReload)}（${displayTimestamp(deadline)}前有效）。`,
    }:{
      model_text:"not shown: this client cannot display native forms. If you are in the user's window, ask the user in plain text in your reply. No user answer has been recorded.",
      user_text:`问题已保存：要回答的窗口显示不了问题表单，暂时没法弹出（${displayTimestamp(deadline)}前有效）。`,
    };
    case 'native_form_interrupted':return presentation.inline?{
      model_text:'No answer was recorded. Ask the user in plain text in this conversation. Do not infer a decision.',
      user_text:'表单未收到答案，AI 会在当前对话中直接询问。',
    }:{
      model_text:'not answered: the native form closed before the answer was saved. Keep working and re-ask when the user can answer.',
      user_text:'表单已关闭，未收到答案。如仍需决定，请重新提出。',
    };
    case 'question_upgrade_required':return{
      model_text:'not sent: this version cannot forward a new user question. Saved. Reload the integration and re-ask via the member the user talks to. Keep working.',
      user_text:'问题已保存，暂未发送。请重新加载集成后，在继续对话的窗口重新提出。',
    };
  }
}
import {displayTimestamp} from '../../shared/time.js';
