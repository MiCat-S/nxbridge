import path from 'node:path';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import type {Peer} from '../../types.js';
import type {LoginRejection,TurnHealth} from './turn-health.js';

export interface LoginPaths {executable?:string;configHome?:string;configHomeExplicit?:boolean}
export interface LoginAttempt extends LoginPaths {rejection:LoginRejection}
type Health=Pick<TurnHealth,'state'|'loginRejection'|'modelRequest'|'lastProgressAt'|'retry'>;


export function loginRejection(host:Peer['host'],health:Health|undefined,now=Date.now()):LoginRejection|undefined{
  if(!health||host==='agy')return;
  if(host==='claude')return health.state==='failed'?health.loginRejection:undefined;
  const request=health.modelRequest;
  if(request&&(request.at<health.lastProgressAt||request.at>now||request.state==='succeeded'))return;
  if(health.state==='failed'){
    if(request?.state==='failed')return request.statusCode===401||request.statusCode===403?request.statusCode:undefined;
    return health.loginRejection;
  }
  if(!['running','silent','networkRetrying'].includes(health.state))return;
  if(request?.blocking&&request.state==='retrying')return request.statusCode===401||request.statusCode===403?request.statusCode:undefined;
  if(health.state==='networkRetrying')return health.retry?.loginRejection;
}


function displayPath(value:string|undefined){
  if(typeof value==='string'&&(path.posix.isAbsolute(value)||path.win32.isAbsolute(value))&&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)&&redactDiagnosticText(value)===value)return value;
}

export function loginProblem(host:'claude'|'codex',login:LoginRejection,failed:boolean,attempt?:LoginPaths,
  member?:{name:string;managed:boolean;interactive?:boolean;verified:boolean}){
  const claude=host==='claude',name=claude?'Claude':'Codex',variable=claude?'CLAUDE_CONFIG_DIR':'CODEX_HOME';
  const who=member?name+'「'+member.name+'」':name;
  if(login===403)return{code:'denied',
    zh:who+' 的请求被服务拒绝（账号没有访问权限）。请检查账号或订阅是否可用，或换一个模型。恢复后会自动接着送，消息先留着。',
    en:'Access denied. Check the account, subscription or model. Messages kept.'};
  if(member&&!member.managed){
    const command=member.verified&&(!claude||member.interactive)?(claude?'/login':'codex login'):undefined;
    const step=command?claude?'请在原窗口输入 /login':'请在与该窗口配置相同的终端运行 codex login':'请核对原会话使用的账号';
    return{code:'login',zh:who+' 的登录已失效，发给它的消息先留着。'+step+'，登录后会自动接着送。',
      en:'Authentication failed. '+(command?'Sign in with '+command+'.':'Check the account for the original session.')};
  }
  const executable=displayPath(attempt?.executable),home=displayPath(attempt?.configHome);
  const settings=[executable&&'启动程序为 '+executable,
    attempt?.configHomeExplicit===false?'未设置 '+variable+(home?'（配置目录为 '+home+'）':''):
      home&&(attempt?.configHomeExplicit===true?variable+'='+home:'配置目录为 '+home)].filter(Boolean).join('，');
  const step=claude?'打开 Claude 并运行 /login':'运行 codex login';
  return{code:'background_login_required',
    zh:who+' 的登录已失效，发给它的消息先留着。'+(settings?settings+'。':'')+
      '请在终端用同样的设置'+step+'，登录后会自动接着送。'+(failed?'登录好后跟 AI 说一声，它会让后台 '+name+' 接着做。':''),
    en:'Background '+name+' authentication failed'+(login===401?' (HTTP 401)':'')+'. The user can sign in with '+
      (claude?'/login in Claude':'codex login')+' in the same environment.'+
      (failed?' After the user confirms login, send that member a normal message asking it to check its last turn and continue. Nothing is replayed.':'')};
}
