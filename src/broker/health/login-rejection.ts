import path from 'node:path';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import type {Peer} from '../../types.js';
import type {LoginRejection,TurnHealth} from './turn-health.js';

export interface LoginPaths {executable?:string;configHome?:string;configHomeExplicit?:boolean}
export interface LoginAttempt extends LoginPaths {rejection:LoginRejection}
type Health=Pick<TurnHealth,'state'|'loginRejection'|'modelRequest'|'lastProgressAt'|'retry'>;


export function loginRejection(host:Peer['host'],health:Health|undefined):LoginRejection|undefined{
  if(!health||host==='agy')return;
  if(host==='claude')return health.state==='failed'&&(health.loginRejection===401||health.loginRejection==='authentication_failed')?health.loginRejection:undefined;
  const request=health.modelRequest;
  if(health.state==='failed'){
    if(request?.state==='failed'&&request.statusCode===403)return;
    return health.loginRejection??(request?.state==='failed'&&request.statusCode===401&&request.at>=health.lastProgressAt?401:undefined);
  }
  if(!['running','silent','networkRetrying'].includes(health.state))return;
  if(request?.blocking&&request.state==='retrying')return request.statusCode===401?401:undefined;
  if(health.state==='networkRetrying')return health.retry?.loginRejection;
}


function displayPath(value:string|undefined){
  if(typeof value==='string'&&(path.posix.isAbsolute(value)||path.win32.isAbsolute(value))&&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)&&redactDiagnosticText(value)===value)return value;
}

export function loginProblem(host:'claude'|'codex',login:LoginRejection,failed:boolean,attempt?:LoginPaths){
  const claude=host==='claude',name=claude?'Claude':'Codex',variable=claude?'CLAUDE_CONFIG_DIR':'CODEX_HOME';
  const executable=displayPath(attempt?.executable),home=displayPath(attempt?.configHome);
  const settings=[executable&&'启动程序为 '+executable,
    attempt?.configHomeExplicit===false?'未设置 '+variable+(home?'（配置目录为 '+home+'）':''):
      home&&(attempt?.configHomeExplicit===true?variable+'='+home:'配置目录为 '+home)].filter(Boolean).join('，');
  const step=claude?'打开 Claude 并运行 /login':'运行 codex login';
  return{code:'background_login_required',
    zh:'后台 '+name+' 登录验证失败。'+(settings?settings+'。':'')+
      '请在终端用同样的设置'+step+'。'+(failed?'登录好后跟 AI 说一声，它会让后台 '+name+' 接着做。':''),
    en:'Background '+name+' authentication failed'+(login===401?' (HTTP 401)':'')+'. The user can sign in with '+
      (claude?'/login in Claude':'codex login')+' in the same environment.'+
      (failed?' After the user confirms login, send that member a normal message asking it to check its last turn and continue. Nothing is replayed.':'')};
}
