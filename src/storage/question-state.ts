
export function waitingQuestion(q:{status:string;userRouting?:object}):boolean{
  return q.status==='pending'||q.status==='awaiting_user'||q.status==='needs_user'&&!!q.userRouting;
}


export const waitingQuestionSql=`(q.status IN ('pending','awaiting_user','needs_user') AND
  CASE WHEN q.status<>'needs_user' THEN 1 WHEN json_valid(q.data) THEN json_extract(q.data,'$.userRouting') IS NOT NULL ELSE 1 END)`;
