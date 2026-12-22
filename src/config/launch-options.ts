import {homedir} from 'node:os';
import path from 'node:path';
import {z} from 'zod';
import {BridgeError} from '../shared/errors.js';
import {codexOptionsWithValues} from '../shared/codex-options.js';
import type {Host} from '../types.js';


export function expandHomePath(value:string,env:NodeJS.ProcessEnv=process.env):string{
  if(!/^~(?:[\\/]|$)/.test(value))return value;
  const root=(process.platform==='win32'?env.USERPROFILE||env.HOME:env.HOME||env.USERPROFILE)||homedir();
  if(value==='~')return root;

  const separator=root.endsWith(path.sep)||root.endsWith('/')?'':path.sep;
  return root+separator+value.slice(2);
}


const launchString=z.string().regex(/^[^\0\uD800-\uDFFF]*$/u);
export const launchPath=launchString.refine(value=>value.trim().length>0).transform(value=>expandHomePath(value));

export const launchHome=launchPath.refine(value=>path.isAbsolute(value)&&
  (process.platform!=='win32'||/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(value)));
export const launchCommand=z.tuple([launchPath]).rest(launchString);


const reservedEnv=/^(?:NXBRIDGE(?:_|$)|CODEX_MANAGED_BY_|(?:PWD|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|CLAUDE_CONFIG_DIR|CODEX_HOME|CODEX_MANAGED_PACKAGE_ROOT|AGY_HOME)$)/i;
const envName=z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).refine(name=>!reservedEnv.test(name));

export const launchEnvironment=z.preprocess(value=>value&&typeof value==='object'&&Object.hasOwn(value,'__proto__')?null:value,
  z.record(envName,launchString)).refine(env=>{
    const names=Object.keys(env);
    return process.platform!=='win32'||new Set(names.map(key=>key.toUpperCase())).size===names.length;
  },'Windows 环境变量名不能只靠大小写区分');

type Conflict={zh:string;en:string};
export function environmentIssue(key:string,value:unknown,issue:z.core.$ZodIssue):Conflict&{name?:string}{
  const name=value&&typeof value==='object'&&Object.hasOwn(value,'__proto__')?'__proto__':issue.path[0];
  if(typeof name==='string'&&/^[a-z_]\w*$/i.test(name)){
    if(name==='__proto__'||reservedEnv.test(name)){
      const replacement=key==='hosts.codex.env'&&name.toUpperCase()==='CODEX_HOME'?'hosts.codex.home':
        key==='hosts.claude.env'&&name.toUpperCase()==='CLAUDE_CONFIG_DIR'?'hosts.claude.home':undefined;
      return{name,zh:'不能设置保留变量 '+name+(replacement?'，请改用 '+replacement:'，请移除该变量'),
        en:'Remove the reserved variable '+name+(replacement?', use '+replacement+' instead':'')};
    }
    return{name,zh:name+' 的值要写成一段文字，不能含空字符（NUL）或无法识别的字符',en:name+' must be text without NUL or invalid characters'};
  }
  if(issue.code==='custom'){
    const names=value&&typeof value==='object'?Object.keys(value):[],same=names.filter(name=>names.some(other=>other!==name&&other.toUpperCase()===name.toUpperCase()));
    return same.length?{zh:'Windows 不区分变量名大小写，'+same.join('、')+' 是同一个变量，请只保留一个',en:'Windows treats '+same.join(', ')+' as one variable; keep only one'}:{zh:issue.message,en:'On Windows, variable names cannot differ only by case'};
  }
  return{zh:'变量名只能用字母、数字和下划线（不能以数字开头），值要写成文字',en:'Use names made of letters, digits and underscores (not starting with a digit) and text values'};
}


function inlineSettings(value:string):{env?:unknown;invalid?:boolean}{
  const text=value.trim();
  if(!text.startsWith('{'))return{};
  try{return{env:JSON.parse(text).env};}catch{return{invalid:true};}
}
function settingEnvironments(args:unknown):unknown[]{
  const layers:unknown[]=[];
  if(Array.isArray(args))for(let i=0;i<args.length;i++){
    const arg=args[i] as string;
    if(arg==='--settings')layers.push(inlineSettings(args[++i]).env);
    else if(arg.startsWith('--settings='))layers.push(inlineSettings(arg.slice(11)).env);
  }
  return layers;
}


const loaderEnv=new Set([
  'PATH','PATHEXT','COMSPEC','SYSTEMROOT','WINDIR','PSMODULEPATH','ENV','BASH_ENV','SHELLOPTS','BASHOPTS','PROMPT_COMMAND','ZDOTDIR','FPATH','GCONV_PATH',
  'NODE_OPTIONS','NODE_PATH','NPM_CONFIG_NODE_OPTIONS','NPM_CONFIG_SCRIPT_SHELL','BUN_OPTIONS','ELECTRON_RUN_AS_NODE',
  'PYTHONHOME','PYTHONPATH','PYTHONSTARTUP','PYTHONINSPECT','PERL5OPT','PERL5LIB','PERLLIB','RUBYOPT','RUBYLIB','GEM_HOME','GEM_PATH',
  'JAVA_TOOL_OPTIONS','_JAVA_OPTIONS','JDK_JAVA_OPTIONS','CLASSPATH','DOTNET_STARTUP_HOOKS',
]);
export const isLoaderEnvironment=(name:string):boolean=>/^(?:LD_|DYLD_|BASH_FUNC_)/i.test(name)||loaderEnv.has(name.toUpperCase());
export function assertModelLaunchEnvironment(key:string,before:unknown,after:unknown):void{
  const settings=key==='hosts.claude.args';
  if(!key.endsWith('.env')&&!settings)return;

  const original=settings?settingEnvironments(before):[before],updated=settings?settingEnvironments(after):[after];
  for(let i=1;i<=Math.max(original.length,updated.length);i++){
    const previous=(original.at(-i)??{}) as Record<string,string>,next=(updated.at(-i)??{}) as Record<string,string>;
    for(const name of new Set([...Object.keys(previous),...Object.keys(next)]))if(isLoaderEnvironment(name)&&previous[name]!==next[name]){
      const field=key+(settings?' --settings.env':'');
      throw Object.assign(new BridgeError('config_manual_required',field+' 中的 '+name+' 会改变程序的启动方式，这个入口不能改：请运行 nxbridge config set，或直接编辑 config.toml。'),
        {model_message:name+' in '+field+' changes how the program launches; this tool cannot add, change or remove it. On explicit user request, run nxbridge config set or edit config.toml.'});
    }
  }
}

const reservedArgs:Record<Host,Set<string>>={
  claude:new Set(['-p','--print','--input-format','--output-format','--include-partial-messages','--permission-prompt-tool',
    '--bg','--background','-n','--name','-r','--resume','--session-id','-c','--continue','--fork-session','--no-session-persistence',
    '--permission-mode','--dangerously-skip-permissions','--allow-dangerously-skip-permissions','--messaging-socket-path',
    '--strict-mcp-config','--disable-slash-commands','--model','--effort','--sdk-url','--bare','-w','--worktree','-v']),
  codex:new Set(['--no-daemon','--managed-daemon','--listen','--ws-auth','--ws-token-file','--remote','--remote-auth-token-env',
    '-C','--cd','-m','--model','-p','--profile','-s','--sandbox','-a','--ask-for-approval','--full-auto','--dangerously-bypass-approvals-and-sandbox',
    '--yolo','--oss','--local-provider']),
  agy:new Set(['--dangerously-skip-permissions','--add-dir','--conversation','--model','--effort','-r','--resume','-i','--prompt-interactive','-p','--print','--prompt','--remote-agent','--login','--logout','--status']),
};
const controlArgs=new Set(['-','--','-h','--help','-V','--version']);
const noValueArgs=new Set(['--verbose','--search','--no-alt-screen']);
const codexCommands=new Set(['app-server','exec','resume','fork','login','logout','plugin','features']);
const codexReservedConfig=/^(?:(?:profile|default_permissions|approval_policy|approvals_reviewer|sandbox_mode|sandbox_workspace_write|thread_unload_delay_secs|check_for_update_on_startup|model_provider|model|model_reasoning_effort|service_tier|permissions\.nxbridge_bootstrap|features\.plugins)(?=\.|$)|permissions$|features$)/;

function codexConfigConflict(flag:string,value:string|undefined):Conflict|undefined{

  value=value?.replace(/^\s*["']?profiles["']?\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*')/i,'profiles._');
  const equals=value?.indexOf('=')??-1;
  const key=value&&!value.startsWith('-')&&equals>0?value.slice(0,equals).replace(/[\s"']/g,'').toLowerCase():'';
  if(!key)return{zh:flag+' 需要 key=value 参数',en:flag+' requires a key=value argument'};

  const profile=/^profiles(?:\.[^.]+)?(?:\.(.+))?$/.exec(key);
  const reserved=profile&&!profile[1]?'profiles':codexReservedConfig.exec(profile?.[1]??key)?.[0];
  if(reserved)return{zh:'请移除 '+flag+' 对 '+reserved+' 的覆盖，这项由 nxbridge 管理',en:'Remove the '+flag+' override for '+reserved+', which nxbridge manages'};
}


function argumentConflict(host:Host,args:readonly string[]):Conflict|undefined{
  let acceptsValue=false;
  for(let index=0;index<args.length;index++){
    const arg=args[index]!;
    if(!arg.startsWith('-')){
      if(host==='codex'&&codexCommands.has(arg)||host==='agy'&&arg==='acp')
        return{zh:'请移除子命令 '+arg,en:'Remove the '+arg+' subcommand'};
      if(!acceptsValue)return{zh:'请移除子命令或单独的值（只能写以 - 开头的选项和它们的值）',en:'Remove subcommands and positional arguments'};
      acceptsValue=host==='claude';
      continue;
    }
    const equal=arg.indexOf('='),short=/^-[^-]./.test(arg);
    const flag=short?arg.slice(0,2):equal<0?arg:arg.slice(0,equal);
    if(controlArgs.has(flag)||reservedArgs[host].has(flag)){
      const profile=flag==='--effort'?'effort':flag==='--model'||flag==='-m'?'model':undefined;
      const key=profile&&'partners.'+host+'.'+profile;
      return{zh:'不能覆盖 '+flag+(key?'，请改用 '+key:'，请移除该参数'),
        en:'Remove the managed option '+flag+(key?', use '+key+' instead':'')};
    }
    acceptsValue=equal<0&&!short&&!noValueArgs.has(flag);
    if(host==='claude'&&flag==='--settings'){
      const value=equal>=0?arg.slice(equal+1):args[++index];
      if(!value?.trim()||value.startsWith('-'))return{zh:'--settings 需要 JSON 对象或设置文件路径',en:'--settings requires a JSON object or a settings file path'};
      const settings=inlineSettings(value);
      if(settings.invalid)return{zh:'--settings 的 JSON 格式无效',en:'Use valid JSON for --settings'};
      if(settings.env!==undefined){
        const parsed=launchEnvironment.safeParse(settings.env);
        if(!parsed.success){
          const error=environmentIssue('hosts.claude.env',settings.env,parsed.error.issues[0]!);
          return{zh:'--settings 的 env '+error.zh,en:'In --settings env, '+error.en};
        }
      }
      acceptsValue=false;
    }
    if(host==='codex'){
      acceptsValue=false;
      if(['-c','--config','--enable','--disable'].includes(flag)){
        const value=short?arg.slice(2).replace(/^=/,''):equal>=0?arg.slice(equal+1):args[++index];
        if(flag==='-c'||flag==='--config'){
          const conflict=codexConfigConflict(flag,value);
          if(conflict)return conflict;
        }else if(!value||value.startsWith('-')||value.trim()==='plugins')
          return{zh:flag+' 需要功能名，且不能修改 plugins',en:flag+' requires a feature name and cannot change plugins'};
      }else if(!short&&equal<0){
        const next=args[index+1];
        if(codexOptionsWithValues.has(flag)){
          if(!next||next.startsWith('-'))return{zh:flag+' 缺少参数值',en:'Provide a value for '+flag};
          acceptsValue=true;
        }else if(next!==undefined&&!next.startsWith('-')&&!codexCommands.has(next))
          return{zh:'无法判断 '+flag+' 后面那一项是不是它的值，请写成 '+flag+'=<值> 的形式',en:'Use --flag=value for an unrecognized option so its value cannot be mistaken for a subcommand'};
      }
    }
  }
}

export function assertLaunchArgs(host:Host,args:readonly string[]):void{
  const reason=argumentConflict(host,args);
  if(reason)throw new BridgeError('launch_args_conflict','hosts.'+host+'.args '+reason.zh+'。');
}

export const launchArgs=(host:Host)=>z.array(launchString).max(64).superRefine((args,ctx)=>{
  const reason=argumentConflict(host,args);
  if(reason)ctx.addIssue({code:'custom',message:reason.zh,params:{en:reason.en}});
});
