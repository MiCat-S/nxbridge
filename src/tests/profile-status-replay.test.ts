import assert from 'node:assert/strict';
import test from 'node:test';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {modStatusWire} from '../broker/health/mod-status-wire.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {modelStatus} from '../integration/mcp/model-output.js';
import {formatStatus} from '../integration/mcp/presentation.js';
import {formatRoomStatus,type StatusProblem} from '../integration/room-copy.js';
import {modelTraces} from './support/model-traces.js';
import {clockBase,profileStatusFixture} from './support/profile-status-fixture.js';

type Snapshot=Awaited<ReturnType<ReturnType<typeof profileStatusFixture>>>;
const occurrences=(text:string,value?:string)=>value?text.split(value).length-1:0;

function observe({member,room,foreground,fault,bar,surface,partner,diagnostic,warnings,foreignId}:Snapshot){
  const members=member?[{...member,member_id:member.member_id??member.id,in_foreground:foreground}]:[];
  const id=members[0]?.member_id;
  const {problems,status_bar}=projectStatus({room,members,agy:fault?{state:'held',memberId:id,membershipId:'g',code:fault,
    status_text:{zh:'Gemini 运行异常。',en:'Gemini runtime failure.'}}:undefined});
  const status={room,members,problems,status_bar};
  const packet=modStatusWire({...status,partner:partner?members[0]:undefined,paired:partner,
    status_bar:bar==='barMissing'?{}:bar==='barBlocked'?{user:'请先处理审批。'}:status_bar}) as Record<string,any>;
  const profile=packet.members[0]?.partner_profile,notice=profile?.tier_notice;
  const compact=surface==='mod'||surface==='oldMod';
  const copy=(p:StatusProblem)=>surface==='mcp'?p.en:p.zh;
  let text:string;
  if(compact){

    const old=packet.paired&&packet.partner?.partner_profile?.tier_notice;
    text=packet.status_bar.user??packet.status_bar.info??(surface==='oldMod'&&old?.saved===undefined?old?.message:'')??'';
  }else if(surface==='mcp')text=JSON.stringify(modelStatus(status));
  else if(surface==='doctor')text=buildDoctorVerdict({bridge:{peers:members,problems}}).issues.map(item=>item.zh).join('\n');
  else if(surface==='cli')text=formatStatus(status);
  else if(surface==='legacy')text=formatRoomStatus({room,members});
  else text=formatRoomStatus(status);

  const observed=problems.filter(p=>p.member_id===id&&p.code&&['profile_warning','profile_failed','profile_pending','profile_unknown','AGY_PROFILE_UNKNOWN','tier_notice'].includes(p.code));
  if(foreground){
    assert.equal(observed.length,0);
    assert.equal(notice,undefined);
    if(member?.partner_profile?.tier_notice)assert.ok(!text.includes(member.partner_profile.tier_notice.message));
  }
  const count=(code:string)=>{
    const problem=observed.find(p=>p.code===code);
    return problem?occurrences(text,copy(problem)):0;
  };
  for(const item of observed.filter(p=>p.quiet))assert.equal(text.includes(copy(item)),false,'静默期不应出现等待说明');
  const row=observed.find(p=>!p.quiet&&(compact||p.code!=='tier_notice')&&text.includes(copy(p)));
  return {
    row:row?.code??'',since:row?.since===undefined?-1:row.since-clockBase,quiet:observed.some(p=>p.quiet),
    profileState:profile?.requested&&Object.keys(profile.requested).length?profile.status:'',queued:!!profile?.queued,
    memberWarnings:count('profile_warning'),otherWarnings:warnings.filter(w=>w.includes(foreignId)).length,
    configWarnings:warnings.filter(w=>w.includes('配置提示')).length,frozenWarnings:warnings.filter(w=>w.includes('frozen-profiles.json')).length,
    tierLines:count('tier_notice'),tierMessage:!!notice?.message,saved:diagnostic?.saved??'',diagnostic:!!diagnostic,
    held:!!profile?.delivery_held,partner:!!packet.partner,noticeSaved:notice?.saved??'',noticeReported:notice?.reported??'',
  };
}

for(const [name,frames] of modelTraces<ReturnType<typeof observe>>('profileStatus')){
  test('托管设置与档位的跨界面回放 '+name,async t=>{
    const next=profileStatusFixture(t,frames[0]!.event);
    for(const [index,{event,state}] of frames.entries()){
      const snapshot=await next(event);
      assert.deepEqual(observe(snapshot),state,name+' '+index+' '+event);
    }
  });
}
