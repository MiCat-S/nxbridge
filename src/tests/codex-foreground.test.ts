import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import { Store } from '../storage/store.js';
import {CodexForegroundWindows,matchingCodexForegroundWindows,type CodexForegroundWindow} from '../hosts/codex/codex-foreground.js';
import {generationFormat} from '../process/process.js';
import {currentWindowScope,prepareWindowScope} from '../process/window-scope.js';

test('窗口记录跨实例保留，未知代次不关闭，已退出代次按独立会话清理',async t=>{
  const store=new Store(':memory:');t.after(()=>store.close());const ended:string[]=[],states=new Map<number,'alive'|'dead'|'unknown'>([[1,'unknown'],[2,'alive']]);
  const create=()=>new CodexForegroundWindows(store,async window=>{ended.push(window.sessionId!);},async records=>records.map(record=>states.get(record.pid)!));
  let windows=create();windows.register({endpoint:'shared',sessionId:'first',foreground:{pid:1,procStart:'one'}});windows.register({endpoint:'shared',sessionId:'second',foreground:{pid:2,procStart:'two'}});
  windows=create();await windows.sweep();assert.deepEqual(ended,[]);states.set(1,'dead');await windows.sweep();assert.deepEqual(ended,['first']);
  await windows.sweep();assert.deepEqual(ended,['first']);assert.equal(store.setting<any[]>('codexForegroundWindows')?.length,1);
});

for(const state of ['alive','unknown'] as const)test('同 UUID 的其他窗口代次为 '+state+' 时不设置退出屏障',async t=>{
  const store=new Store(':memory:');t.after(()=>store.close());let sibling:'alive'|'dead'|'unknown'=state,ended=0;
  const windows=new CodexForegroundWindows(store,async()=>{ended++;},async records=>records.map(record=>record.pid===1?'dead':sibling));
  windows.register({endpoint:'shared',sessionId:'same',foreground:{pid:1,procStart:'one'}});windows.register({endpoint:'shared',sessionId:'same',foreground:{pid:2,procStart:'two'}});
  await windows.sweep();assert.equal(ended,0);sibling='dead';await windows.sweep();assert.ok(ended>0);assert.deepEqual(store.setting('codexForegroundWindows'),[]);
});

test('跨域同号的窗口仍保护租约，不在本机采样、授权或按退出回报清除',async t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  await prepareWindowScope();
  const current=currentWindowScope(),entry={endpoint:'shared',sessionId:'same',foreground:{pid:9,procStart:'109',generationFormat}};
  const scope={domain:current?.domain==='windows'?'linux':'windows',machine:'1'.repeat(64),bootId:randomUUID(),uptime:10};
  const foreign={...entry,foreground:{...entry.foreground,scope}};
  const unmeasured={...entry,foreground:{...entry.foreground,localBroker:randomUUID()}};
  store.setSetting('codexForegroundWindows',[foreign,unmeasured]);
  const probed:number[]=[];
  const windows=new CodexForegroundWindows(store,async()=>assert.fail('未能核对的异域窗口仍有可能存活'),async rows=>{
    probed.push(...rows.map(row=>row.pid));return rows.map(()=>'dead');
  });
  const all=()=>matchingCodexForegroundWindows(store,'shared','same');
  const local=()=>matchingCodexForegroundWindows(store,'shared','same','local');
  await windows.sweep();await assert.rejects(windows.end(entry),{code:'holder_unknown'});
  assert.deepEqual(probed,[]);assert.deepEqual(local(),[]);assert.deepEqual(all(),[foreign,unmeasured]);
  windows.register(entry);
  assert.equal(all().length,3);assert.equal(local().length,1);
  assert.equal(local()[0]!.foreground.generationFormat,generationFormat);
  if(current)assert.equal(local()[0]!.foreground.scope?.machine,current.machine);
  else assert.ok(local()[0]!.foreground.localBroker);
  await windows.end(entry);
  assert.deepEqual(probed,[9]);assert.equal(all().length,3);
});

test('同域重启只结清上一代，升级前记录不补写代次格式',async t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  await prepareWindowScope();
  const current=currentWindowScope(),old={endpoint:'old',foreground:{pid:1,procStart:'101'}};
  const rows:CodexForegroundWindow[]=[old];
  if(current){
    const scope=current.domain==='windows'?{...current,uptime:current.uptime!+86_400}:{...current,bootId:randomUUID()};
    rows.push({endpoint:'prior',foreground:{pid:2,procStart:'102',generationFormat,scope}});
  }
  store.setSetting('codexForegroundWindows',rows);
  const ended:string[]=[],probed:unknown[]=[];
  const windows=new CodexForegroundWindows(store,async window=>{ended.push(window.endpoint);},async records=>{
    probed.push(...records);return records.map(()=>'unknown');
  });
  await windows.sweep();
  assert.deepEqual(probed,[old.foreground]);assert.deepEqual(ended,current?['prior']:[]);
  assert.deepEqual(store.setting('codexForegroundWindows'),[old]);
});

test('核验过程中同一进程改连新后台，原快照不能清除重新登记的记录',async t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const row={endpoint:'shared',sessionId:'same',foreground:{pid:9,procStart:'109',generationFormat}};
  const windows:CodexForegroundWindows=new CodexForegroundWindows(store,async()=>assert.fail('已重新登记'),async records=>{
    windows.register({...row,runtimeId:'new'});return records.map(()=>'dead');
  });
  windows.register({...row,runtimeId:'old'});await windows.sweep();
  assert.deepEqual(matchingCodexForegroundWindows(store,'shared').map(value=>value.runtimeId),['new']);
});
