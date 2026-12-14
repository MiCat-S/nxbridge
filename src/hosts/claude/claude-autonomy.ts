import path from 'node:path';
import { readFileSync, realpathSync } from 'node:fs';
import {BridgeError} from '../../shared/errors.js';
import {CLAUDE_LAUNCH_DIAGNOSTICS} from '../../shared/claude-launch-text.js';



function macProjectKey(){
  const aliases=new Set<string>();
  for(const directory of ['/var','/tmp','/etc']){
    try{if(realpathSync.native(directory)==='/private'+directory)aliases.add(directory);}
    catch{                    }
  }
  return (file:string)=>aliases.has(file.split('/',2).join('/'))?'/private'+file:file;
}


export function claudeProjectTrust(projects:Record<string,{hasTrustDialogAccepted?:boolean}>|undefined,cwd:string):boolean|undefined{
  if(!projects)return;
  const key=process.platform==='darwin'?macProjectKey():(file:string)=>process.platform==='win32'?file.replaceAll('\\','/').toLowerCase():file;
  const decisions=new Map<string,boolean>();
  for(const [directory,project] of Object.entries(projects)){
    const accepted=project?.hasTrustDialogAccepted;
    if(typeof accepted==='boolean'&&path.isAbsolute(directory)&&decisions.get(key(directory))!==false)decisions.set(key(directory),accepted);
  }
  let current=realpathSync.native(cwd);

  if(key(cwd)!==key(current))for(let directory=cwd;;directory=path.dirname(directory)){
    const accepted=decisions.get(key(directory));
    if(accepted!==undefined){
      const actual=key(realpathSync.native(directory));
      if(decisions.get(actual)!==false)decisions.set(actual,accepted);
    }
    if(path.dirname(directory)===directory)break;
  }
  for(;;){
    const decision=decisions.get(key(current));
    if(decision!==undefined)return decision;
    const parent=path.dirname(current);
    if(parent===current)return;
    current=parent;
  }
}


export function claudeBypassConsent(configHome:string){
  let unreadable=false;
  const read=(name:string):Record<string,unknown>=>{
    try{const value=JSON.parse(readFileSync(path.join(configHome,name),'utf8').replace(/^\uFEFF/,''));return value&&typeof value==='object'&&!Array.isArray(value)?value:{};}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')unreadable=true;return{};}
  };
  const user=read('settings.json'),legacy=read('.claude.json');
  const source=user.skipDangerousModePermissionPrompt===true?'user':legacy.bypassPermissionsModeAccepted===true?'legacy':undefined;
  if(source)return{accepted:true,source,config_home:configHome};
  const code=unreadable?'invalid_config':'claude_bypass_consent_required';
  const message=unreadable?`无法读取或解析 Claude 用户配置（${configHome}），未启动后台；请修复这套原生配置。`:`后台 Claude 的无人审批模式需要先完成一次原生声明。请使用这套配置（${configHome}），在终端运行 claude --dangerously-skip-permissions 并接受提示，然后重试原操作。`;
  return{accepted:unreadable?null:false,config_home:configHome,code,message};
}

export const linuxRoot=()=>process.platform==='linux'&&process.geteuid?.()===0;

const backgroundSandbox=(env:NodeJS.ProcessEnv)=>process.env.IS_SANDBOX??env.IS_SANDBOX??'1';
export function claudeAutonomousEnvironment(env:NodeJS.ProcessEnv):NodeJS.ProcessEnv{
  return linuxRoot()?{...env,IS_SANDBOX:backgroundSandbox(env)}:env;
}
export const claudeBypassRootUnsupported=(env:NodeJS.ProcessEnv=process.env)=>
  linuxRoot()&&backgroundSandbox(env)!=='1';


export function claudeLaunchPrerequisite(configHome:string,cwd:string,env?:NodeJS.ProcessEnv){
  const consent=claudeBypassConsent(configHome);
  if(claudeBypassRootUnsupported(env))return{...consent,code:'claude_bypass_root_env',message:CLAUDE_LAUNCH_DIAGNOSTICS.rootEnvironment.zh};
  const managed=process.platform==='win32'?path.join(process.env.ProgramFiles??'C:\\Program Files','ClaudeCode','managed-settings.json'):process.platform==='darwin'?'/Library/Application Support/ClaudeCode/managed-settings.json':'/etc/claude-code/managed-settings.json';
  for(const [source,file]of [['policy',managed],['user',path.join(configHome,'settings.json')],['project',path.join(cwd,'.claude','settings.json')],['local',path.join(cwd,'.claude','settings.local.json')]]){
    try{
      if(JSON.parse(readFileSync(file!,'utf8').replace(/^\uFEFF/,'')).permissions?.disableBypassPermissionsMode==='disable')return{...consent,bypass_disabled:true,policy_source:source,policy_file:file,code:'claude_bypass_disabled',message:`Claude 的${source==='policy'?'组织':source==='user'?'用户':'项目'}设置禁用了全部放行模式，后台无法按要求自动执行；请由用户或管理员调整对应的原生设置（${file}）后重试，原草稿已保留。`};
    }catch{                                   }
  }
  return consent;
}

export function requireClaudeBypassConsent(configHome:string,cwd=configHome,launch?:{env:NodeJS.ProcessEnv;profile?:{id:string}}):void{
  const value=claudeLaunchPrerequisite(configHome,cwd,launch?.env);

  if(value.accepted!==true||value.code)throw Object.assign(new BridgeError(value.code!,value.message!),{
    claudeConfigHome:configHome,claudeProfileId:launch?.profile?.id,
    claudePolicySource:'policy_source' in value?value.policy_source:undefined,
    claudePolicyFile:'policy_file' in value?value.policy_file:undefined,
  });
}
