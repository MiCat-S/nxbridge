import {MESSAGE_ID_PREFIX_RE} from '../shared/message-ids.js';


export function messageIdPrefix(prefix:string){
  if(!MESSAGE_ID_PREFIX_RE.test(prefix))return{range:false,sql:'substr(id,1,length(?))=?',params:[prefix,prefix]};
  const upper=prefix.slice(0,-1)+String.fromCharCode(prefix.charCodeAt(prefix.length-1)+1);
  return{range:true,sql:'id>=? AND id<?',params:[prefix,upper]};
}
