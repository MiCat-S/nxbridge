import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {promisify} from 'node:util';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {overrideEnvironment} from '../tests/support/environment.js';
import {temporaryDirectory} from '../tests/support/temporary.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {readJson} from '../shared/files.js';
import {loadConfig} from '../config/load.js';
import {brokerCall} from '../ipc/ipc.js';
import {processIdentity} from '../process/process.js';
import {installedCacheDirectories} from '../install/installation.js';
import {publishEnvironment,seedHistoricalHostConfig} from './publish-fixture.js';

const baseline=process.env.NXBRIDGE_TEST_MEMBER_BASELINE;
test('旧命令升级后同一服务保留搭档工具，再更新时同步迁移服务和取件钩子',{skip:!baseline,timeout:170000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),bin=path.join(root,'bin');
  const codex=path.join(root,'codex'),claude=path.join(root,'claude');
  for(const dir of [home,bin,codex,claude])mkdirSync(dir);
  const restore=overrideEnvironment({NXBRIDGE_HOME:home,CODEX_HOME:codex,CLAUDE_CONFIG_DIR:claude});
  t.after(async()=>{try{await temp.cleanup();}finally{restore();}});
  const env=publishEnvironment(home,bin),launcher=path.join(home,'bin','nxbridge.cjs'),target=path.join(PACKAGE_ROOT,'publish');
  seedHistoricalHostConfig(home);
  const filename=path.join(codex,'config.toml');
  writeFileSync(filename,'model_verbosity = "low"\n','utf8');
  const run=async(entry:string,...args:string[])=>{
    const {stdout}=await promisify(execFile)(process.execPath,[entry,...args,'--bin-dir',bin],{cwd:root,env,windowsHide:true,timeout:75000,maxBuffer:8*1024*1024});
    assert.equal(JSON.parse(stdout).installed,true);
  };
  await run(path.join(baseline!,'nxbridge.mjs'),'setup');
  const native=await processIdentity(process.pid);
  const peer=await brokerCall('register',{host:'codex',sessionId:'upgrade-member',cwd:root,kind:'root',permission:'prompting',
    endpoint:{mode:'embedded',address:'',epoch:'upgrade',pid:native.pid,procStart:native.startedAt}},{home});
  for(const stage of ['legacy','current']){
    await run(launcher,'update','--from',target);
    assert.match(readFileSync(filename,'utf8'),/model_verbosity = "low"/);
    assert.equal(loadConfig(home).partnerProfiles?.codex?.source,'host');
    const status=await brokerCall('status',{}, {home});
    assert.ok(status.peers.some((p:any)=>p.id===peer.id&&p.sessionId==='upgrade-member'));
    for(const host of ['codex','claude'] as const){
      const expected=host==='codex'?(stage==='legacy'?'claude':'nxbridge'):(stage==='legacy'?'codex':'bridge');
      const caches=installedCacheDirectories(host==='codex'?codex:claude,host);
      assert.ok(caches.length);
      for(const directory of [path.join(home,'marketplace','plugins',host),...caches]){
        const {mcpServers}=readJson<any>(path.join(directory,'.mcp.json'));
        assert.deepEqual(Object.keys(mcpServers),[expected]);
        if(host==='codex'){
          const {hooks}=readJson<any>(path.join(directory,'hooks','hooks.json'));
          const pickup=hooks.PostToolUse.flatMap((group:any)=>group.hooks).filter((hook:any)=>hook.tool==='nxbridge_hook');
          assert.deepEqual(pickup.map((hook:any)=>hook.server),[expected]);
        }
      }
      const server=readJson<any>(path.join(caches[0]!,'.mcp.json')).mcpServers[expected];
      const client=new Client({name:'member-upgrade',version:'1'});
      try{
        await client.connect(new StdioClientTransport({...server,cwd:root,env,stderr:'pipe'}));
        const names=(await client.listTools()).tools.map(tool=>tool.name);
        for(const name of ['choose_partner','partner_profile','recover_partner'])assert.ok(names.includes(name));
      }finally{await client.close();}
    }
  }
});
