import type {Host} from '../types.js';
import {BridgeError,type ConfigurationLocation} from './errors.js';

export class LaunchEntryError extends BridgeError{
  constructor(code:string,readonly entry:LaunchEntryIssue){
    super(code,launchEntryText(entry).zh);
  }
}
export const launchEntryFacts=(error:unknown)=>error instanceof LaunchEntryError?{entry:error.entry}:{};

export interface LaunchEntryIssue {
  key:`hosts.${Host}.${'command'|'binary'|'home'}`;
  value:string;
  file?:string;
  managed?:boolean;
  reason?:'shim'|'invalid';
  configError?:ConfigurationLocation;
}


export function launchEntryText(entry:LaunchEntryIssue,context?:'room'|'selection'|'doctor'){
  const {key,file,value,managed,configError}=entry,home=key.endsWith('.home'),command=key.endsWith('.command');
  const after=context==='selection'?'改好后再选一次':context==='room'?'改好后会自动继续':context==='doctor'?'改好后再检查一次启动入口':'';
  const enAfter=context==='selection'?' Select it again after fixing the settings.':context==='room'?' Work resumes automatically after the fix.':
    context==='doctor'?' Check the launch entry again after the fix.':'';
  if(configError){
    const {file,line,key}=configError;
    return{zh:file+' 第 '+line+' 行'+(key?'的 '+key+' ':'')+'配置有误。请先改正并保存'+(after?'，'+after:'')+'。',
      en:'Correct the invalid '+(key??'setting')+' in '+file+' at line '+line+' and save the file.'+enAfter};
  }
  const where=file?file.replace(/^.*[\\/]/,'').replace(/:(\d+):\d+$/,' 第 $1 行'):'nxbridge 配置中';
  const set='请在独立终端运行 nxbridge config set '+key;
  const enFix=managed?'Use nxbridge config set '+key+' in an independent terminal':'Edit '+key+(file?' in '+file:' in the nxbridge settings');
  if(home){
    const action=managed?set+' <正确的配置目录>；不需要固定目录的话，运行 nxbridge config unset '+key:'请在 '+where+'改成正确的配置目录，或删掉这一项';
    return{zh:key+' 指向的目录不存在或无法访问（'+value+'）。'+action+'，沿用你平时的方式。'+(after?after+'。':''),
      en:key+' points to an unavailable directory ('+value+'). '+enFix+' to set the correct directory, or '+
        (managed?'run nxbridge config unset '+key:'remove the setting')+' to use your usual login.'+enAfter};
  }
  const shim=entry.reason==='shim';
  const detail=shim?key+' 指向的是命令行包装脚本（'+value+'），后台需要它背后的程序。':
    key+(entry.reason==='invalid'?' 指向的文件无法作为程序运行':' 指定的程序不存在或无法运行')+'（'+value+'）。';
  const windows=shim||entry.reason==='invalid'&&process.platform==='win32';
  const program=key.startsWith('hosts.claude.')?'claude.exe 或 cli.js':key.startsWith('hosts.codex.')?'codex.exe 或 codex.js':'agy.exe';
  const target=windows?program+' 的完整路径':'程序的完整路径';
  const action=!managed?'请在 '+where+(command?'把第一项':'')+'改成'+(windows?' ':'')+target:command?set+' 重新设置（JSON 数组，第一项写'+(windows?' ':'')+target+'）':set+' <'+target+'>';
  const enDetail=shim?key+' points to a shell wrapper ('+value+'). Background sessions need the underlying program.':
    key+' points to an unavailable program ('+value+').';
  return{zh:detail+action+(after?'，'+after:'')+'。',en:enDetail+' '+enFix+' to specify the full path of '+
    (windows?program.replace(' 或 ',' or '):'the executable')+(command?' as the first argument':'')+'.'+enAfter};
}
