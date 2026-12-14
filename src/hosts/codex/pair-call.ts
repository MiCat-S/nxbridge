
export const pairCallId=(id:string,attempts:number)=>'nxbridge-'+id+(attempts>1?'.'+attempts:'');
export const injectionSourceId=(callId:string)=>callId.slice('nxbridge-'.length).replace(/\.\d+$/,'');
export function matchesPairCall(receipt:{messageId:string;callId?:string;roomReceipt?:unknown},attempts:number):boolean{

  return !receipt.roomReceipt&&(!receipt.callId?.startsWith('nxbridge-')||receipt.callId===pairCallId(receipt.messageId,attempts));
}
