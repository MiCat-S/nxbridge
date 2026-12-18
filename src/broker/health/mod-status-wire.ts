import type {StatusProblem} from '../../integration/room-copy.js';



type Fields=Record<string,unknown>;
export function modStatusWire<T extends Fields>(view:T,rows:readonly StatusProblem[]=(view.problems as StatusProblem[]|undefined)??[]){
  const result:Fields={...view};
  delete result.expired_question_notices;
  const visible=(id:unknown,...codes:string[])=>rows.some(row=>!row.quiet&&row.member_id===id&&codes.includes(row.code??''));
  function member(item:Fields){
    const copy={...item},id=item.member_id??item.id;

    if(item.enabled===false)delete copy.delivery_wait;
    if(!visible(id,'claude_auto_mode','mode_blocked'))delete copy.claude_auto_mode;
    if(!visible(id,'claude_context_hold'))delete copy.claude_context_hold;
    if(!visible(id,'permission_change'))delete copy.permission_change;
    if(copy.partner_profile){
      const {tier_diagnostic:_diagnostic,...profile}=copy.partner_profile as Fields;
      if(!visible(id,'tier_notice'))delete profile.tier_notice;
      if(!visible(id,'profile_warning'))delete profile.warnings;
      if(!visible(id,'profile_failed'))delete profile.failure_text;
      copy.partner_profile=profile;
    }
    return copy;
  }
  if(view.self)result.self=member(view.self as Fields);
  if(view.partner)result.partner=member(view.partner as Fields);
  if(Array.isArray(view.members))result.members=view.members.map(member);
  if(Array.isArray(view.integrationIssues))result.integrationIssues=view.integrationIssues.map(issue=>{
    if(!issue.quiet)return issue;
    const {status_text:_status,human_message:_human,model_message:_model,message:_message,...facts}=issue;
    return facts;
  });
  return result;
}
