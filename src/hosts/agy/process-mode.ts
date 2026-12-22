type ProcessMode='interactive'|'headless'|'acp'|'unsupported';
type Argument='option'|'value'|'session'|'optional'|'literal';
type Parse={next:Argument;matched:boolean;headless:boolean};

const values=new Set(['--add-dir','--agent','--effort','-i','--prompt-interactive','--input-format','--json-schema',
  '--log-file','--mode','--model','-m','--output-format','--print-timeout','--project','--settings']);
const output=new Set(['-p','--print','--prompt']);
const required=new Set(['--conversation','-c']),optional=new Set(['--resume','-r']);
const switches=new Set(['--json','--dangerously-skip-permissions']);
const management=new Set(['plugin','help','version','login','usage','--login','--logout','--status','--help','-h','--version','-V']);



export function agyProcessMode(argv:readonly string[],target?:{sessionId:string;bound:boolean}):ProcessMode{
  if(!argv[0])return 'unsupported';
  let states:Parse[]=[{next:'option',matched:false,headless:false}],denied=false;
  for(const arg of argv.slice(1)){
    const eq=arg.indexOf('='),flag=eq<0?arg:arg.slice(0,eq),option=arg.startsWith('-')&&arg.length>1;
    const pending=new Map<string,Parse>();
    for(const state of states){
      const keep=(next:Argument='option',matched=state.matched,headless=state.headless)=>{
        pending.set(next+Number(matched)+Number(headless),{next,matched,headless});
      };
      const select=(session:string)=>{
        if(target&&(state.matched||session!==target.sessionId))denied=true;
        else keep('option',true);
      };
      if(state.next==='literal'){keep('literal');continue;}
      if(state.next==='value'){keep();continue;}
      if(arg==='acp')return 'acp';
      if(flag==='--remote-agent'||flag==='-remote-agent'||management.has(option?flag:arg)){denied=true;continue;}
      if(state.next==='session'||state.next==='optional'){
        if(!option){select(arg);continue;}
        if(state.next==='session'||target){denied=true;continue;}
      }
      if(arg==='--')keep('literal');
      else if(target&&/^-[cr]./.test(flag))denied=true;
      else if(/^-p./.test(flag))keep('option',state.matched,true);
      else if(required.has(flag)||optional.has(flag)){
        if(eq>=0)select(arg.slice(eq+1));
        else keep(required.has(flag)?'session':'optional');
      }else if(output.has(flag))keep(eq<0?'value':'option',state.matched,true);
      else if(values.has(flag))keep(eq<0?'value':'option');
      else{
        keep();
        if(option&&eq<0&&!switches.has(flag))keep('value');
      }
    }
    if(!pending.size)return 'unsupported';
    states=[...pending.values()];
  }
  if(denied||states.some(state=>state.next==='session'||target&&(state.next==='optional'||
    !state.matched&&!target.bound||state.matched!==states[0]!.matched)))return 'unsupported';
  return states.some(state=>state.headless)?'headless':'interactive';
}
