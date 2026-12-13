
export function agyPickupStep(callId:string):number|undefined{
  const match=/^[^:\s]+:(0|[1-9]\d*)$/.exec(callId);
  if(match&&Number.isSafeInteger(Number(match[1])))return Number(match[1]);
}

export interface AgyPickup {step:number;messages:readonly string[];notices?:readonly string[]}


export function agyPickupReceipt(content:string,stepIndex:number,steps:ReadonlyMap<string,AgyPickup>){
  for(const line of content.split('\n')){
    if(!line.includes('"room_receipt"'))continue;
    let result;
    try{result=JSON.parse(line);}catch{continue;}
    const token=result?.room_receipt,expected=steps.get(token?.id);
    if(!expected||expected.step!==stepIndex||result?.status!=='received'||!Array.isArray(result.messages))continue;
    const {messages,notices}=expected;
    if(messages.length!==result.messages.length||!messages.every((id,index)=>
      result.messages[index]?.message_id===id&&typeof result.messages[index].message==='string'))continue;
    if(notices&&!notices.every((id,index)=>result.notices?.[index]?.notice_id===id&&typeof result.notices[index].message==='string'))continue;
    const ids=messages.length?messages:notices;
    if(ids?.length&&ids[0]===token.anchor)return{batchId:token.id as string,shortIds:[...ids]};
  }
}
