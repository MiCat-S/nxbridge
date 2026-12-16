
export function agyPickupStep(callId:string):number|undefined{
  const match=/^[^:\s]+:(0|[1-9]\d*)$/.exec(callId);
  if(match&&Number.isSafeInteger(Number(match[1])))return Number(match[1]);
}

export interface AgyPickup {step:number;messages:readonly string[];notices?:readonly string[]}
export type AgyPickupRejection='step_mismatch'|'malformed_packet'|'ordered_ids'|'anchor_mismatch';

function pickupMismatch(ids:readonly string[],items:Record<string,unknown>[]|undefined,key:'message_id'|'notice_id'):AgyPickupRejection|undefined{
  for(let index=0;index<ids.length;index++){
    const item=items?.[index];
    if(item?.[key]!==ids[index])return'ordered_ids';
    if(typeof item?.message!=='string')return'malformed_packet';
  }
}


export function agyPickupReceipt(content:string,stepIndex:number,steps:ReadonlyMap<string,AgyPickup>,
  rejected?:(batchId:string,reason:AgyPickupRejection)=>void){
  for(const line of content.split('\n')){
    if(!line.includes('"room_receipt"'))continue;
    let result;
    try{result=JSON.parse(line);}catch{continue;}
    const token=result?.room_receipt,expected=steps.get(token?.id);
    if(!expected)continue;
    if(expected.step!==stepIndex){rejected?.(token.id,'step_mismatch');continue;}
    if(result?.status!=='received'||!Array.isArray(result.messages)){rejected?.(token.id,'malformed_packet');continue;}
    const {messages,notices}=expected;
    const mismatch=messages.length!==result.messages.length?'ordered_ids':
      pickupMismatch(messages,result.messages,'message_id')??(notices&&pickupMismatch(notices,result.notices,'notice_id'));
    if(mismatch){rejected?.(token.id,mismatch);continue;}
    const ids=messages.length?messages:notices;
    if(ids?.length&&ids[0]===token.anchor)return{batchId:token.id as string,shortIds:[...ids]};
    rejected?.(token.id,'anchor_mismatch');
  }
}
