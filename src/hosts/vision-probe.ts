import {randomInt} from 'node:crypto';
import {mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {encode} from '@jimp/pngjs';
import {executeContainedCommand} from '../process/contained-command.js';
import {resolveCli} from '../process/host-command.js';
import {cleanInstanceEnvironment} from '../process/environment.js';
import {processIdentity} from '../process/process.js';

type ManagedProbe = {configHome:string; provider:string; servers(cwd:string):Promise<string[] | undefined>};
type Target = {managed?:ManagedProbe; executable?: string; baseUrl: string; host: 'claude' | 'codex'; model: string; pid: number; procStart: string};
const prompt = 'Read the six digits in this image from left to right. Return only the digits.';
const glyphs = [
  [14,17,17,17,17,17,14], [4,12,4,4,4,4,14], [14,17,1,2,4,8,31], [30,1,1,14,1,1,30],
  [2,6,10,18,31,2,2], [31,16,16,30,1,1,30], [14,16,16,30,17,17,14], [31,1,2,4,8,8,8],
  [14,17,17,14,17,17,14], [14,17,17,15,1,1,14],
];


function challenge(answer: string) {
  const width = 264, height = 66, data = Buffer.alloc(width * height * 4, 255);
  [...answer].forEach((digit, index) => {
    glyphs[Number(digit)]!.forEach((row, y) => {
      for (let x = 0; x < 5; x++) {
        if (!(row & (16 >> x))) continue;
        for (let v = 0; v < 6; v++) for (let u = 0; u < 6; u++) {
          const pixel = (12 + y * 6 + v) * width + 12 + index * 42 + x * 6 + u;
          data.fill(0, pixel * 4, pixel * 4 + 3);
        }
      }
    });
  });
  return Buffer.from(encode({width, height, data}));
}

function confirmed(host: Target['host'], model: string, output: string, answer: string): boolean {
  const lines = output.trim().split(/\r?\n/).map(line => JSON.parse(line));
  const last = lines.at(-1);
  if (host === 'claude') {
    const messages = lines.filter(event => event.type === 'assistant').map(event => event.message);
    const content = messages.flatMap(message => message.content);
    const text = content.filter(block => block.type === 'text').at(-1);
    return lines.every(event => ['system','assistant','result','rate_limit_event'].includes(event.type)) &&
      messages.every(message => message.model === model) &&
      content.every(block => ['thinking','redacted_thinking','text'].includes(block.type)) &&
      text?.text?.trim() === answer && lines.filter(event => event.type === 'result').length === 1 &&
      last.type === 'result' && last.subtype === 'success' && last.is_error === false &&
      last.num_turns === 1 && last.result?.trim() === answer;
  }
  const replies = lines.filter(event => event.type === 'item.completed' && event.item.type === 'agent_message');
  return lines[0]?.type === 'thread.started' && lines[1]?.type === 'turn.started' &&
    lines.slice(2,-1).every(event => ['item.started','item.updated','item.completed'].includes(event.type) &&
      ['reasoning','agent_message'].includes(event.item?.type)) &&
    last.type === 'turn.completed' && replies.at(-1)?.item.text?.trim() === answer;
}


async function codexArgs(target: Target, cwd: string, env: NodeJS.ProcessEnv): Promise<string[] | undefined> {
  const {managed} = target, provider = managed?.provider ?? 'vision_probe';
  const servers = managed ? await managed.servers(cwd) : [];
  if (!servers) return;
  env.CODEX_HOME = managed?.configHome ?? cwd;
  if (!managed) {
    await writeFile(path.join(cwd,'config.toml'),[
      '[model_providers.vision_probe]', 'name="Vision probe"', 'wire_api="responses"',
      'base_url='+JSON.stringify(target.baseUrl), 'env_key="OPENAI_API_KEY"',
    ].join('\n'),{mode:0o600});
  }
  const instructions = path.join(cwd,'instructions.md');
  await writeFile(instructions,'Respond only to the image recognition task.');
  const options = [
    'model_provider='+JSON.stringify(provider),'model_providers.'+provider+'.request_max_retries=0',
    'model_providers.'+provider+'.stream_max_retries=0','suppress_unstable_features_warning=true',
    'analytics.enabled=false','check_for_update_on_startup=false','history.persistence="none"',
    'log_dir='+JSON.stringify(cwd),'sqlite_home='+JSON.stringify(cwd),'model_instructions_file='+JSON.stringify(instructions),
    'developer_instructions=""','project_doc_max_bytes=0','notify=[]','web_search="disabled"',
    'default_permissions="vision_probe"','permissions.vision_probe.filesystem={":root"="none"}',
    'permissions.vision_probe.network.enabled=false','approval_policy="never"',
    ...servers.map(name=>'mcp_servers.'+name+'.enabled=false'),
    ...['plugins','remote_plugin','shell_tool','shell_snapshot','hooks','apps','multi_agent','multi_agent_v2','image_generation',
      'unified_exec','view_image','memories','browser_use','computer_use','code_mode','sleep_tool','goals',
      'unbounded_connection_retries'].map(name=>'features.'+name+'=false'),
  ];
  return ['--no-daemon','exec','--ignore-rules','--ephemeral','--skip-git-repo-check','--json','--model',target.model,
    ...options.flatMap(value=>['-c',value]),'--image',path.join(cwd,'image.png'),'--',prompt];
}

export async function nativeVisionProbe(home: string, target: Target, signal: AbortSignal,
  dependencies = {canonical:async (file:string)=>realpath(file), identity:processIdentity, execute:executeContainedCommand, environment:process.env,
    digits:() => String(randomInt(1_000_000)).padStart(6,'0')}): Promise<boolean> {
  const {host, pid, procStart, model} = target, deadline = performance.now() + 15000;
  const live = await dependencies.identity(pid,{deadline});

  const selected = target.executable ?? resolveCli(host).command;
  if (live.startedAt !== procStart || !live.image || !path.isAbsolute(live.image) || !path.isAbsolute(selected) ||
    path.basename(selected).replace(/\.exe$/i,'').toLowerCase() !== host || signal.aborted) return false;
  const executable = await dependencies.canonical(selected);
  if (executable !== await dependencies.canonical(live.image)) return false;
  const {env} = cleanInstanceEnvironment(dependencies.environment);
  if (!target.managed && target.baseUrl !== (host === 'claude' ? env.ANTHROPIC_BASE_URL : env.OPENAI_BASE_URL)) return false;
  if (host === 'claude' && (env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX || env.CLAUDE_CODE_USE_FOUNDRY)) return false;
  const cwd = await mkdtemp(path.join(tmpdir(),'nxbridge-vision-'));
  try {
    const answer = dependencies.digits(), image = challenge(answer);
    let args: string[], input: string | undefined;
    if (host === 'claude') {
      env.CLAUDE_CONFIG_DIR = cwd;
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
      env.CLAUDE_CODE_MAX_RETRIES = '0';
      args = ['--bare','-p','--no-session-persistence','--tools','','--strict-mcp-config','--disable-slash-commands',
        '--max-turns','1','--input-format','stream-json','--output-format','stream-json','--verbose',
        '--system-prompt','Respond only to the image recognition task.','--model',model];
      input = JSON.stringify({type:'user',message:{role:'user',content:[
        {type:'image',source:{type:'base64',media_type:'image/png',data:image.toString('base64')}},
        {type:'text',text:prompt},
      ]}})+'\n';
    } else {
      const prepared = await codexArgs(target,cwd,env);
      if (!prepared) return false;
      args = prepared;
      await writeFile(path.join(cwd,'image.png'),image);
    }
    const {stdout} = await dependencies.execute(executable,args,{cwd,env,home,input,signal,deadline,
      timeout:15000,maxBuffer:128*1024,beforeSpawn:()=>signal.throwIfAborted()});
    return !signal.aborted && confirmed(host,model,stdout,answer);
  } finally {
    await rm(cwd,{recursive:true,force:true,maxRetries:2});
  }
}
