import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {modStatusWire} from '../broker/health/mod-status-wire.js';
import {statusReason} from '../broker/health/status-order.js';
import {modelStatus} from '../integration/mcp/model-output.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import {formatRoomStatus,memberIsForeground,statusBarMore,type StatusProblem} from '../integration/room-copy.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {modelTraces} from './support/model-traces.js';
import {projectionFixture} from './support/status-projection-fixture.js';

const hook=(name:string)=>import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/'+name+'.js')).href);
const {createNativeUser,observeNativeRequests,nativeRequestsText}=await hook('native-user');
const {autoModeText}=await hook('auto-mode');
type View=ReturnType<ReturnType<typeof projectionFixture>>;
type Item={id:number;code:string};
type Detail=Item&{phase:string;quiet:boolean;step:string;command:string;target:number;owner:string};
type State={a:string;b:string;c:string;group:string;service:string;user:string;info:string;owner:string;identity:string;
  more:number;step:string;target:number;paired:boolean;relation:string;held:number;nativePending:boolean;
  rows:Detail[];muted:Detail[];problems:number;quiet:number;oldMod:Item;modRead:Item;statusBar:Item};
const absent={id:-99,code:''};
const advice:Record<string,string>={denied:'account',inbound_held:'inbound',class_mismatch:'inbound',config_error:'config',
  runtime_duplicates:'verifyWindow',session_conflict:'verifyWindow',runtime_blocked:'verifyWindow',restart_incomplete:'verifyWindow',
  codex_identity_conflict:'verifyWindow',waiting_context:'firstPrompt',pair_lost:'onSend',login:'checkAccount',
  mod_stale:'checkPlugin',mod_action:'checkPlugin'};
const commands:Record<string,string>={'nxbridge pickup':'pickup','codex resume':'resumeSession','claude --resume':'resumeSession',
  'nxbridge open claude --member':'open','nxbridge open codex --member':'open','nxbridge on codex --member':'enable',
  'nxbridge resume --member':'resumePair','nxbridge room resume --room':'resumeRoom','/reload-plugins':'reload',
  '/login':'login','codex login':'login','agy acp --login':'login'};


function detail(problem:StatusProblem):Detail{
  const {owner,zh}=problem,code=statusReason(problem);
  const id=problem.member_id?Number(problem.member_id):['room_paused','pair_paused'].includes(code)?0:-1;
  const command=Object.keys(commands).find(key=>zh.includes(key))??'';
  const target=command.endsWith('--member')||command.endsWith('--room')?Number(zh.split(command+' ')[1]?.match(/^\d+/)?.[0]):
    command==='codex resume'||command==='claude --resume'?Number(zh.split(command+' session-')[1]?.match(/^\d+/)?.[0]):command?id:0;
  const step=commands[command]??(owner!=='user'?'':code==='needs_human'&&/原窗口处理|它的窗口处理/.test(zh)?'approval':advice[code]??'original');
  return{id,code,phase:problem.phase??'',owner,step,command,target,quiet:!!problem.quiet};
}
function forms(){
  let local=createNativeUser(),requests:Record<string,unknown>[]=[],questions:Record<string,unknown>[]=[];
  return (event:string)=>{
    const expires=Date.now()+600000;
    switch(event){
      case'promote':case'rejoin':case'detach':case'clearB':case'done':case'lazy':
        local=createNativeUser();requests=[];questions=[];break;
      case'nativeRequest':case'nativePermission':case'nativeTool':
        requests=[{request_id:'q',kind:event==='nativePermission'?'permission':'form',expires_at:expires,tool_only:event==='nativeTool'}];break;
      case'nativeDelegated':requests[0]!.native_form_required=true;break;
      case'nativeSubmitting':local.submitting.add('q');break;
      case'toolOther':case'toolHere':case'toolWaiting':case'toolRouted':
        questions=[{expires_at:new Date(expires).toISOString(),user_routing:{member_id:event==='toolOther'?'1':'2',tool_only:true,
          state:event==='toolRouted'||event==='toolOther'?'routed':'held',same_window:event==='toolHere'}}];break;
    }
    return{local,requests,questions};
  };
}

function surfaces(view:View,why:string){
  const {data,problems,status_bar,paired}=view;
  const members=data.members;
  const self=members[1]!,partner=members[0]!;
  const status={self,partner,paired,members,problems,status_bar,pending:0,questions:[],integrationIssues:data.integrationIssues,
    identityIssues:[{message:'Untranslated diagnostic, member 94821'}],expired_question_notices:['已撤销的旧提示']};
  const model=modelStatus(status);
  const doctor=buildDoctorVerdict({bridge:{peers:members,problems,identityIssues:status.identityIssues}}).issues.filter(row=>row.code==='member_problem');
  const shown=problems.filter(row=>!row.quiet);
  assert.deepEqual((model.problems as StatusProblem[]).map(statusReason),shown.map(statusReason),why+' 模型可读原因');
  assert.deepEqual(doctor.map(issue=>issue.en),shown.map(issue=>issue.en),why+' 诊断');
  const output=[formatStatus(status),formatRoomStatus({...status,room:data.room}),formatGlobalStatus({peers:members,problems})];
  for(const text of output){
    assert.doesNotMatch(text,/Untranslated diagnostic|94821|已撤销的旧提示/,why);
    let offset=0;
    for(const row of shown){
      const at=text.indexOf(row.zh,offset);
      assert.notEqual(at,-1,why+' 缺少 '+row.code+' '+text);
      offset=at+row.zh.length;
    }
    for(const row of problems)if(row.quiet&&!shown.some(p=>p.zh===row.zh))
      assert.ok(!text.includes(row.zh),why+' 泄漏 '+row.code);
  }
}

for(const [name,frames] of modelTraces<State>('statusProjection')){
  test('状态投影、命令和各读取面逐帧回放 '+name,t=>{
    const next=projectionFixture(t),form=forms();
    for(const [i,{event,state}] of frames.entries()){
      const why=name+' '+i+' '+event;
      const view=next(event),{data,paired,problems,status_bar,held}=view;
      const {local,requests,questions}=form(event);
      const item=(row?:StatusProblem)=>row?{id:detail(row).id,code:statusReason(row)}:absent;
      const shown=problems.filter(p=>!p.quiet),rows=shown.map(detail),muted=problems.filter(p=>p.quiet).map(detail);
      assert.deepEqual(rows,state.rows,why+' 可见');
      assert.deepEqual(muted,state.muted,why+' 静默');
      const user=shown.find(p=>p.owner==='user'),info=shown.find(p=>p.owner!=='user');
      for(const [line,row] of [[status_bar.user,user],[status_bar.info,info]] as const){
        if(!row)assert.equal(line,undefined,why);
        else assert.ok(line?.includes(row.zh),why+' 状态栏');
      }
      const top=status_bar.user??status_bar.info;
      const actual=top?item(shown.find(p=>top.includes(p.zh))):absent;
      const leader=rows[0],target=data.members.find(m=>m.id===String(leader?.id));
      const surface=(id:number)=>rows.find(row=>row.id===id)?.code??'';
      const {wire}=view;
      const packet=modStatusWire({self:data.members[1],partner:paired?data.members[0]:undefined,paired,status_bar,
        native_requests:requests,questions,integrationAction:wire.integrationAction,integrationReloadOutcome:wire.integrationReloadOutcome,
        integrationIssues:data.integrationIssues,expired_question_notices:['已撤销的旧提示'],
        ...(held>=0?{delivery_admission:{inbound:{held}}}:{})},problems) as Record<string,any>;
      for(const key of ['self','partner','native_requests','integrationAction','integrationReloadOutcome','integrationIssues'])
        assert.ok(Object.hasOwn(packet,key),why+' '+key);
      assert.equal(packet.expired_question_notices,undefined,why);
      observeNativeRequests(local,packet);
      const nativePending=!!nativeRequestsText(local);

      const partner=packet.paired&&packet.partner;
      const oldMod=partner?.state==='needsHuman'&&partner.delivery_wait?.state==='needs_human'?{id:1,code:'needs_human'}:
        packet.delivery_admission?.inbound?.held>0?{id:2,code:'inbound_held'}:nativePending?{id:2,code:'needs_human'}:
        packet.status_bar.user?item(user):packet.self.claude_context_hold?.zh?{id:2,code:'claude_context_hold'}:
        autoModeText(packet.self.claude_auto_mode)?{id:2,code:'claude_auto_mode'}:packet.status_bar.info?item(info):
        partner?.partner_profile?.tier_notice?{id:1,code:'tier_notice'}:absent;
      const more=top?.match(/另有 (\d+) 项/)?.[1];
      if(more)assert.ok(top?.endsWith(statusBarMore(Number(more))),why);
      const read=packet.status_bar.user??packet.status_bar.info;
      assert.deepEqual({rows,muted,a:surface(1),b:surface(2),c:surface(3),group:surface(0),service:surface(-1),
        user:item(user).code,info:item(info).code,owner:leader?.owner??'',step:leader?.step??'',target:leader?.target??0,
        identity:target?target.owner==='nxbridge'&&!memberIsForeground(target)?'backend':'window':'',
        more:Number(more??0),problems:problems.length,quiet:muted.length,paired,held:packet.delivery_admission?.inbound?.held??-1,
        relation:data.room?.kind??'',nativePending,modRead:read?item(shown.find(p=>read.includes(p.zh))):absent,statusBar:actual,oldMod},state,why);
      surfaces(view,why);
    }
  });
}
