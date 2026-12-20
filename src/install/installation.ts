import {embeddedSource} from "../shared/embedded-source.js";
import {fileWork} from '../shared/workload.js';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {atomicJson,readJson,sameDirectory} from '../shared/files.js';
import {CLI_PATH} from '../shared/package-location.js';
import {windowsPowerShell} from '../shared/windows-tools.js';
import {BridgeError} from '../shared/errors.js';
import { persistentEnvironment, temporaryPath } from '../process/environment.js';
import { windowsNodeDiscovery } from './node-runtime.js';
import { atomicWriteText } from '../storage/atomic-file.js';

export interface ManagedFile {file:string;content:string}
export interface ShimPlan {directory:string|null;files:ManagedFile[];launcher:ManagedFile[];command:string;reason:string;notice?:string}
const MARKER='nxbridge-owned-v1';
const key=(value:string)=>process.platform==='win32'?path.resolve(value).toLowerCase():path.resolve(value);
const quoteSh=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
function writableParent(directory:string):boolean{
  let current=directory;
  while(!existsSync(current)){const parent=path.dirname(current);if(parent===current)return false;current=parent;}
  try{if(!statSync(current).isDirectory())return false;accessSync(current,constants.W_OK);return true;}catch{return false;}
}

export function inside(directory:string,filename:string):boolean{
  const relative=path.relative(key(directory),key(filename));return relative!==''&&!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative);
}

const ownerPrefix=MARKER+' ';
export function managedMarker(home:string):string{return ownerPrefix+path.resolve(home);}
export function matchesManagedMarker(owner:unknown,home:string):boolean{
  if(typeof owner!=='string'||!owner.startsWith(ownerPrefix))return false;
  const recorded=owner.slice(ownerPrefix.length);
  return path.isAbsolute(recorded)&&sameDirectory(recorded,home);
}
export function ownsFile(filename:string,home:string):boolean{
  try{
    const content=readFileSync(filename,'utf8');
    if(path.extname(filename).toLowerCase()==='.json')return matchesManagedMarker(JSON.parse(content).owner,home);
    return content.split(/\r?\n/).slice(0,3).some(line=>matchesManagedMarker(line.replace(/^(?:#|\/\/|::) /,''),home));
  }catch{return false;}
}

export function toolSpecificBin(directory:string):boolean{
  return /(?:^|[\\/])(?:\.cargo|\.rustup|\.?pyenv|\.?rbenv|\.?asdf|\.?nvm|\.?fnm|\.?volta|\.?mise)(?:[\\/]|$)|(?:^|[\\/])go[\\/]bin(?:[\\/]|$)/i.test(directory);
}

export function preferredBinDirectories(userHome:string,env:NodeJS.ProcessEnv,platform:NodeJS.Platform=process.platform,nodeDirectory?:string):{directory:string;reason:string}[]{
  const paths=platform==='win32'?path.win32:path.posix;
  const prefix=env.npm_config_prefix??env.NPM_CONFIG_PREFIX;
  const relative=prefix?paths.relative(userHome,prefix):undefined;
  const userPrefix=relative!==undefined&&relative!==''&&relative!=='..'&&!relative.startsWith('..'+paths.sep)&&!paths.isAbsolute(relative);
  const npmBin=prefix&&userPrefix?(platform==='win32'?prefix:paths.join(prefix,'bin')):undefined;
  return[
    {directory:paths.join(userHome,'.local','bin'),reason:'优先使用通用用户命令目录 ~/.local/bin'},
    {directory:paths.join(userHome,'bin'),reason:'优先使用通用用户命令目录 ~/bin'},
    ...(npmBin&&(!nodeDirectory||!sameDirectory(npmBin,nodeDirectory))?[{directory:npmBin,reason:'使用用户目录内的 npm 全局前缀命令目录'}]:[]),
    ...(platform==='win32'&&env.APPDATA?[{directory:paths.join(env.APPDATA,'npm'),reason:'使用用户 npm 全局命令目录'}]:[]),
    ...['.npm-global','.npm'].map(name=>({directory:paths.join(userHome,name,'bin'),reason:'使用用户 npm 全局命令目录'})),
    ...(env.HOMEBREW_PREFIX?[{directory:paths.join(env.HOMEBREW_PREFIX,'bin'),reason:'使用当前用户可写的 Homebrew 命令目录'}]:[]),
    ...(platform==='darwin'?['/opt/homebrew/bin','/usr/local/bin'].map(directory=>({directory,reason:'使用当前用户可写的 Homebrew 常用命令目录'})):[]),
  ].filter(value=>!toolSpecificBin(value.directory));
}

export function planShim(home:string,options:{directories?:string[];pathValue?:string;entry?:string;node?:string;platform?:NodeJS.Platform;runtime?:Record<string,unknown>}={}):ShimPlan{
  const platform=options.platform??process.platform,delimiter=platform==='win32'?';':':';
  const persistent=options.pathValue===undefined&&!options.directories?persistentEnvironment():undefined;
  const directories=[...new Set((options.pathValue??persistent?.PATH??process.env.PATH??'').split(delimiter).filter(Boolean).map(directory=>path.resolve(directory.replace(/^"|"$/g,''))))];
  const stable=directories.filter(directory=>!temporaryPath(directory,persistent??process.env));
  const names=platform==='win32'?['nxbridge.exe','nxbridge.ps1','nxbridge.cmd','nxbridge','nxbridge.cjs']:['nxbridge'];

  const existing=stable.filter(directory=>names.some(name=>ownsFile(path.join(directory,name),home)));
  const userHome=persistent?.USERPROFILE??persistent?.HOME??homedir();

  const node=options.node??process.execPath,nodeDirectory=path.dirname(node);
  const candidates=options.directories?.map(directory=>({directory,reason:'使用显式指定且已经在 PATH 中的目录'}))??[
    ...existing.map(directory=>({directory,reason:'保留已有的 nxbridge 自有命令位置'})),
    ...preferredBinDirectories(userHome,{...process.env,...persistent},platform,nodeDirectory).filter(value=>stable.some(directory=>sameDirectory(directory,value.directory))),
    ...stable.filter(directory=>inside(userHome,directory)&&!toolSpecificBin(directory)&&!sameDirectory(directory,nodeDirectory)).map(directory=>({directory,reason:'使用其他已经在 PATH 中的可写用户目录；未选择工具专属目录'})),
  ];
  const entry=options.entry??CLI_PATH,bin=path.join(home,'bin'),launcherPath=path.join(bin,'nxbridge.cjs');
  const launcher=[
    {file:path.join(bin,'node-discovery.ps1'),content:`# ${managedMarker(home)}\n${windowsNodeDiscovery()}\n`},

    {file:launcherPath,content:                                 embeddedSource("javascript", `// ${managedMarker(home)}
const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process'),{pathToFileURL}=require('node:url');
if(process.argv[2]==='hook'&&!process.env.NXBRIDGE_HOOK_STARTED_AT)process.env.NXBRIDGE_HOOK_STARTED_AT=String(performance.timeOrigin);
const runtime=JSON.parse(fs.readFileSync(path.join(__dirname,'runtime.json'),'utf8'));
const node=fs.existsSync(runtime.node)?runtime.node:process.execPath;
const native=file=>{const value=fs.realpathSync.native(file);return process.platform==='win32'?value.toLowerCase():value;};
const sameNode=native(node)===native(process.execPath);
if(sameNode&&Number(process.versions.node.split('.')[0])<24)throw new Error('nxbridge 需要 Node.js 24 或更高版本；请安装兼容版本后运行 bin/nxbridge.cjs update。');
const args=process.argv.slice(2),dedicated=path.join(path.dirname(runtime.entry),args[0]+'-entry.mjs'),entry=['mcp','mod','hook'].includes(args[0])&&fs.existsSync(dedicated)?dedicated:runtime.entry;
if(process.platform==='win32'&&process.env.NXBRIDGE_AGY_GLOBAL_PLUGIN==='1'&&process.env.NXBRIDGE_AGY_ACP_INLINE==='1'&&args.length===3&&args[0]==='mcp'&&args[1]==='--host'&&args[2]==='agy')process.chdir(runtime.home);
const compileCache=['mcp','mod'].includes(args[0])?path.join(process.env.NXBRIDGE_HOME||runtime.home,'run','compile-cache'):undefined;
if(sameNode){process.env.NXBRIDGE_HOME=process.env.NXBRIDGE_HOME||runtime.home;if(compileCache)require('node:module').enableCompileCache(compileCache);import(pathToFileURL(entry).href).catch(error=>{process.stderr.write('nxbridge：'+error.message+'\\n');process.exitCode=1;});}
else{const child=spawn(node,[entry,...args],{stdio:'inherit',windowsHide:true,shell:false,env:{...process.env,NXBRIDGE_HOME:process.env.NXBRIDGE_HOME||runtime.home,...(compileCache&&!process.env.NODE_COMPILE_CACHE?{NODE_COMPILE_CACHE:compileCache}:{})}});
child.on('error',error=>{process.stderr.write('nxbridge：'+error.message+'\\n');process.exitCode=1;});
child.on('exit',(code,signal)=>{process.exitCode=code??(signal?1:0);});}
`)},
    {file:path.join(bin,'runtime.json'),content:JSON.stringify({...options.runtime,owner:managedMarker(home),node,entry,home},null,2)+'\n'},
  ];
  for(const file of launcher)if(existsSync(file.file)&&!ownsFile(file.file,home))throw new BridgeError('launcher_conflict',`运行入口存在非 nxbridge 文件：${file.file}，未覆盖。`);
  let directory:string|null=null,reason='没有符合条件的可写 PATH 目录；不修改 PATH，也不自动安装到工具专属目录';
  for(const candidate of candidates){
    if(!directories.some(value=>key(value)===key(candidate.directory)))continue;
    if(writableParent(candidate.directory)){directory=path.resolve(candidate.directory);reason=candidate.reason;break;}
  }
  const quotePs=(value:string)=>"'"+value.replaceAll("'","''")+"'";
  const command=platform==='win32'?`& ${quotePs(node)} ${quotePs(launcherPath)}`:`${quoteSh(node)} ${quoteSh(launcherPath)}`;
  if(!directory)return{directory,files:[],launcher,command,reason,notice:'没有找到既在 PATH 中又可写的通用用户目录，未安装 nxbridge 命令，也没有修改 PATH。请用下面的完整命令运行，或用 --bin-dir 指定一个已在 PATH 中的目录。'};
  for(const name of names){
    const filename=path.join(directory,name);
    if(existsSync(filename)&&!ownsFile(filename,home))throw new BridgeError('shim_conflict',`${filename} 已有一个不属于本次安装的 nxbridge 命令，未覆盖。`);
  }
  const shadow=directories.slice(0,directories.findIndex(value=>key(value)===key(directory))).flatMap(value=>names.map(name=>path.join(value,name))).find(filename=>existsSync(filename)&&!ownsFile(filename,home));
  const notice=shadow?`PATH 中较早的 ${shadow} 会遮住本次安装的命令。请调整 PATH 顺序，或用完整命令 ${command} 运行。`:undefined;
  const files:ManagedFile[]=[];

  const shellPath=(value:string)=>quoteSh(platform==='win32'?value.replaceAll('\\','/'):value);
  let fallback='node=node';
  if(platform==='win32'){
    const discovery=`& ([scriptblock]::Create([IO.File]::ReadAllText(${quotePs(path.join(bin,'node-discovery.ps1'))})))`;
    const discover=Buffer.from(discovery,'utf16le').toString('base64');
    files.push({file:path.join(directory,'nxbridge.cmd'),content:                          embeddedSource("cmd", `@echo off\r
:: ${managedMarker(home)}\r
setlocal\r
set "NXBRIDGE_NODE=${node}"\r
if exist "%NXBRIDGE_NODE%" goto launch\r
set "NXBRIDGE_NODE="\r
for /f "delims=" %%N in ('"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -NonInteractive -EncodedCommand ${discover}') do set "NXBRIDGE_NODE=%%N"\r
if not defined NXBRIDGE_NODE exit /b 1\r
:launch\r
"%NXBRIDGE_NODE%" "%~dp0nxbridge.cjs" %*\r
exit /b %errorlevel%\r
`)});
    const wrapper=path.join(directory,'nxbridge.cjs');
    if(!sameDirectory(wrapper,launcherPath))files.push({file:wrapper,content:                                 embeddedSource("javascript", `// ${managedMarker(home)}
require(${JSON.stringify(launcherPath)});
`)});

    const discoverSh=Buffer.from(`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);[Console]::Out.NewLine='';${discovery} -ShellPath`,'utf16le').toString('base64');
    fallback=                         embeddedSource("sh", `{
  node=$(${shellPath(windowsPowerShell())} -NoLogo -NoProfile -NonInteractive -EncodedCommand ${discoverSh}) || exit 1
}`);
  }
  files.push({file:path.join(directory,'nxbridge'),content:                         embeddedSource("sh", `#!/bin/sh
# ${managedMarker(home)}
node=${shellPath(node)}
[ -x "$node" ] || ${fallback}
exec "$node" ${shellPath(launcherPath)} "$@"
`)});
  return{directory,files,launcher,command:'nxbridge',reason,...(notice?{notice}:{})};
}

export function installShim(plan:ShimPlan):ManagedFile[]{
  for(const file of [...plan.launcher,...plan.files]){
    mkdirSync(path.dirname(file.file),{recursive:true});
    atomicWriteText(file.file,file.content);
    if(process.platform!=='win32'&&path.basename(file.file)==='nxbridge')chmodSync(file.file,0o755);
  }
  return[...plan.launcher,...plan.files];
}

export function recoverManagedFiles(home:string,pathValue=process.env.PATH??''):ManagedFile[]{
  const filenames=[path.join(home,'bin','nxbridge.cjs'),path.join(home,'bin','runtime.json'),path.join(home,'bin','node-discovery.ps1'),...pathValue.split(path.delimiter).filter(Boolean).flatMap(directory=>['nxbridge','nxbridge.cmd','nxbridge.ps1','nxbridge.cjs'].map(name=>path.join(directory,name)))];
  return[...new Set(filenames)].filter(filename=>ownsFile(filename,home)).map(file=>({file,content:readFileSync(file,'utf8')}));
}

export function removeManagedFiles(files:ManagedFile[],home:string,dryRun=false):{removed:string[];notes:string[];remaining:ManagedFile[]}{
  const removed:string[]=[],notes:string[]=[],remaining:ManagedFile[]=[];
  for(const file of files){
    if(!existsSync(file.file))continue;
    try{
      if(!ownsFile(file.file,home)||readFileSync(file.file,'utf8')!==file.content){notes.push(`${file.file} 已改变，保留当前内容。`);remaining.push(file);continue;}
      if(!dryRun)rmSync(file.file);removed.push(file.file);
    }catch(error){notes.push(`无法删除 ${file.file}：${String(error)}`);remaining.push(file);}
  }
  return{removed,notes,remaining};
}

export function markMarketplace(root:string,home:string):void{atomicJson(path.join(root,'.nxbridge-owned.json'),{owner:managedMarker(home)});}
export function ownsMarketplace(root:string,home:string):boolean{
  try{return inside(home,root)&&matchesManagedMarker(readJson<{owner:string}>(path.join(root,'.nxbridge-owned.json')).owner,home);}catch{return false;}
}

function cachePlugin(realRoot:string,directory:string,host:'claude'|'codex'){
  if(!inside(realRoot,realpathSync.native(directory)))return;
  const plugin=readJson<{name:string;version?:string}>(path.join(directory,host==='claude'?'.claude-plugin':'.codex-plugin','plugin.json'));
  if(plugin.name==='nxbridge')return plugin;
}

function installedCachePlugins(hostHome:string,host:'claude'|'codex'){
  const plugins=new Map<string,NonNullable<ReturnType<typeof cachePlugin>>>();
  const root=path.join(hostHome,'plugins','cache','nxbridge-local','nxbridge');
  if(!existsSync(root))return plugins;
  const realRoot=realpathSync.native(root);
  if(!inside(realpathSync.native(hostHome),realRoot))return plugins;
  for(const entry of readdirSync(root,{withFileTypes:true})){
    if(!entry.isDirectory())continue;
    const directory=path.join(root,entry.name);
    try{
      const plugin=cachePlugin(realRoot,directory,host);
      if(plugin)plugins.set(directory,plugin);
    }catch{                     }
  }
  return plugins;
}

export function installedCacheDirectories(hostHome:string,host:'claude'|'codex'):string[]{
  return [...installedCachePlugins(hostHome,host).keys()];
}

export function cacheBelongsTo(directory:string,host:'claude'|'codex',home:string):boolean{
  const root=path.dirname(directory),hostHome=path.resolve(directory,'../../../../..');
  try{
    if(!sameDirectory(root,path.join(hostHome,'plugins','cache','nxbridge-local','nxbridge')))return false;
    const realRoot=realpathSync.native(root);
    return inside(realpathSync.native(hostHome),realRoot)&&!!cachePlugin(realRoot,directory,host)&&sameDirectory(readJson<{home:string}>(path.join(directory,'runtime.json')).home,home);
  }catch{return false;}
}


export function ownsModComposerEntry(home:string,filename:string):boolean{
  try{
    if(sameDirectory(filename,path.join(home,'bin','nxbridge.cjs'))){
      const state=readJson<{managedFiles?:ManagedFile[]}>(path.join(home,'setup-state.json'));
      return!!state.managedFiles?.some(file=>sameDirectory(file.file,filename))&&ownsFile(filename,home);
    }
    const receipt=readJson<{owner:string;roots:{directory:string;files:Record<string,string>}[]}>(path.join(home,'install-manifest.json'));
    if(!matchesManagedMarker(receipt.owner,home))return false;
    return receipt.roots.some(root=>Object.keys(root.files).some(relative=>(relative==='plugins/claude/bridge.cjs'||relative==='bridge.cjs'&&cacheBelongsTo(root.directory,'claude',home))&&sameDirectory(path.join(root.directory,relative),filename)));
  }catch{return false;}
}

export function inspectInstallation(home:string):Record<string,unknown>{
  const filename=path.join(home,'setup-state.json');
  if(!existsSync(filename))return{recorded:false};
  try{
    const state=readJson<{disabled?:boolean;managedFiles?:ManagedFile[]}>(filename);
    return{recorded:true,disabled:state.disabled??false,managedFiles:(state.managedFiles??[]).map(file=>({file:file.file,state:!existsSync(file.file)?'missing':readFileSync(file.file,'utf8')===file.content?'current':'modified'})),runtime:'独立发布运行时位于 nxbridge 私有目录，由稳定入口读取当前版本指针',liveLoading:'文件已同步不等于已打开的窗口已加载：若 Claude 窗口支持 /reload-plugins，可在空闲时执行，以实际加载的版本为准。MCP 备用入口到 /mcp 重连，Codex 空闲后执行 restart codex 或原生冷恢复。'};
  }catch(error){return{recorded:true,error:String(error)};}
}


export function installedCacheStatus(home:string):{host:'claude'|'codex';directory:string;cacheVersion:string|null;nativeVersionAtUpdate:string|null;inventoryObservedAt:string|null;nativeInventoryLag:boolean;notice?:string}[]{
  fileWork.pluginCacheChecks++;
  try{
    const state=readJson<{cacheDirectories?:{host:'claude'|'codex';directory:string}[];cacheInventory?:{directory:string;nativeVersion:string|null;observedAt:string}[]}>(path.join(home,'setup-state.json'));

    const inventories=new Map<string,ReturnType<typeof installedCachePlugins>>();
    return(state.cacheDirectories??[]).flatMap(value=>{
      try{
        const hostHome=path.resolve(value.directory,'../../../../..'),key=value.host+':'+hostHome;
        let plugins=inventories.get(key);if(!plugins){plugins=installedCachePlugins(hostHome,value.host);inventories.set(key,plugins);}
        const plugin=plugins.get(value.directory)??[...plugins].find(([directory])=>sameDirectory(directory,value.directory))?.[1];
        if(!plugin||!sameDirectory(readJson<{home:string}>(path.join(value.directory,'runtime.json')).home,home))return[];
        return[{value,version:plugin.version}];
      }catch{return[];}
    }).map(({value,version})=>{
      const inventory=state.cacheInventory?.find(record=>sameDirectory(record.directory,value.directory)),native=inventory?.nativeVersion??null,lag=native!==null&&native!==version;
      const condition=value.host==='codex'?'（需插件已启用，且本次安装已登记的 Codex 进程均已退出）':'';
      return{...value,cacheVersion:version??null,nativeVersionAtUpdate:native,inventoryObservedAt:inventory?.observedAt??null,nativeInventoryLag:lag,...(lag?{notice:`上次更新时原生插件清单显示 nxbridge ${native}，插件文件实际是 ${version}（只同步了文件）；不影响使用，想对齐时再执行一次 nxbridge update${condition}。`}:{})};
    });
  }catch{return[];}
}
