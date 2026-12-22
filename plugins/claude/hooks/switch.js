import { call, markOff } from './mod-control.js';
import { inputSource, attestedHuman, refuseHuman } from './human-origin.js';
import { modelMessage, userMessage } from './errors.js';




const SPEC={name:'set_enabled',isDeferred:true,description:"switch nxbridge for self or a member (target_member_id when several), ONLY on user's explicit request. off keeps window, room + queued msgs, never starts a replacement. on: held msgs deliver as usual",inputSchema:{type:'object',properties:{target_member_id:{type:'string'},target:{type:'string',enum:['self','partner']},enabled:{type:'boolean'},user_requested:{type:'boolean',const:true}},required:['enabled','user_requested'],additionalProperties:false}};
let tool;
export async function switchStart($){tool=(await $.tool.register(SPEC)).tool;}
export async function switchCall($,e,next){
  if(!tool||e.tool!==tool)return next(e);
  if(e.agentId)return{deny:'nxbridge set_enabled: root session only'};
  const input=e;
  if(input.user_requested!==true||input.target!==undefined&&!['self','partner'].includes(input.target)||typeof input.enabled!=='boolean')return{deny:'nxbridge set_enabled: need target_member_id or target=self, enabled bool, user_requested true'};
  try{const value=await call($,'switch',{target:input.target,target_member_id:input.target_member_id,enabled:input.enabled,user_requested:true});if(value?.self??input.target==='self')await markOff(!input.enabled,$);return{result:value?.message??(input.enabled?'nxbridge on':'nxbridge off')};}
  catch(error){return{result:'not switched: '+(error?.model_message?modelMessage(error):error?.message||'call failed')};}
}

export const SWITCH_COMMAND=/^(on|off)(?:\s+(self|claude|codex|agy|gemini))?$/;
export async function switchCommand($,e){
  const match=SWITCH_COMMAND.exec(e.args?.trim()??'');
  const source=await inputSource($,e);
  if(!attestedHuman(e,source))return refuseHuman($,'switch',source,'开关命令必须由你本人在这个 Claude 窗口的输入框里提交。也可以运行 nxbridge on claude、nxbridge on codex 或 nxbridge on agy。');
  const host=match[2]==='self'?undefined:match[2]==='gemini'?'agy':match[2],target=host&&host!=='claude'?'partner':'self';
  try{const value=await call($,'switch',{target,host,enabled:match[1]==='on',origin:'composer'});if(target==='self')await markOff(match[1]!=='on',$);return{text:value?.message??(match[1]==='on'?'已开启':'已关闭')};}
  catch(error){return{text:error?.user_text??'未切换：'+userMessage(error)};}
}
