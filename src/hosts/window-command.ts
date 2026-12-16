import type {Peer} from '../types.js';

export type WindowAction='open'|'release';
export interface WindowSelector {peer_id?:string;target_member_id?:string;pair_id?:string;session_id?:string;interrupt?:boolean}
const safeId=(id?:string|null):id is string=>!!id&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id);


export function retryWindowCommand(action:WindowAction,peer:Pick<Peer,'id'|'host'|'sessionId'>,target:WindowSelector,args?:readonly string[]):string{
  const {host,id,sessionId}=peer;
  const interrupt=action==='open'&&host!=='codex'&&!!target.interrupt;
  const member=target.target_member_id??target.peer_id;
  const session=target.session_id===sessionId&&safeId(sessionId)?sessionId:undefined;
  const pair=safeId(target.pair_id)?target.pair_id:undefined;
  if(action==='open'&&host==='codex'&&session&&args?.length===3&&args[0]==='codex'&&args[1]==='resume'&&args[2]===session)
    return 'nxbridge codex resume '+session;
  const exact=args?.[0]===action&&(args[1]===host||host==='agy'&&args[1]==='gemini');
  const prefix='nxbridge '+action+' '+(exact?args[1]:host);
  if(exact){
    const options=args.slice(2),seen=new Set<string>();
    let matched=true;
    for(let i=0;i<options.length;i++){
      const key=options[i]!;
      if(seen.has(key)){matched=false;break;}
      seen.add(key);
      if(key==='--interrupt'&&interrupt)continue;
      const expected=key==='--member'&&member===id?id:key==='--session'?session:key==='--pair'?pair:undefined;
      if(!safeId(expected)||options[++i]!==expected){matched=false;break;}
    }
    if(matched&&interrupt===seen.has('--interrupt')&&(!pair||seen.has('--pair'))&&(!session||seen.has('--session')))
      return 'nxbridge '+args.join(' ');
  }
  const explicit=member||target.pair_id&&!pair||target.session_id&&!session;
  const selector=explicit&&safeId(id)?' --member '+id:pair?' --pair '+pair:'';
  return prefix+selector+(session&&(!selector||action==='release')?' --session '+session:'')+(interrupt?' --interrupt':'');
}
