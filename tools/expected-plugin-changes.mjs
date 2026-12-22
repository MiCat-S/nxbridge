import {lstatSync} from 'node:fs';
import path from 'node:path';


export function recordedCodexCache(home, {cacheBelongsTo, readJson, sameDirectory}) {
  const file = path.join(home, 'setup-state.json');
  if (!lstatSync(file, {throwIfNoEntry: false})) return;
  const state = readJson(file);
  const records = (state.cacheInventory ?? state.cacheDirectories ?? []).filter(row => row.host === 'codex');
  const directory = records[0]?.directory;
  const invalid = () => Error('安装记录无法确认唯一且完整的 Codex 插件缓存。请核对本次安装及其 Codex 配置目录。');
  if (state.codexInstalled !== true || state.disabled || state.pendingSetup || !records.length ||
      records.some(row => typeof row.directory !== 'string' || !path.isAbsolute(row.directory) ||
        !sameDirectory(row.directory, directory) ||
        (row.nativeVersion != null && row.nativeVersion !== path.basename(directory)))) throw invalid();
  const nativeHome = path.resolve(directory, '../../../../..');
  if (state.hostHomes?.codex !== undefined && !sameDirectory(state.hostHomes.codex, nativeHome)) throw invalid();
  if (state.cacheInventory && state.cacheDirectories &&
      !state.cacheDirectories.some(row => row.host === 'codex' && sameDirectory(row.directory, directory))) throw invalid();
  if (!cacheBelongsTo(directory, 'codex', home) || !lstatSync(directory).isDirectory()) throw invalid();
  return {directory, nativeHome};
}


export function parseExpectedChanges(values = []) {
  const expected = new Map();
  for (const value of values) {
    const match = /^([^=]+)=([a-fA-F0-9]{64})$/.exec(value);
    if (!match) throw Error('--expected-change 需要 <插件相对路径>=<64 位 SHA-256 十六进制摘要>');
    const [, name, hash] = match;
    if (!name.startsWith('skills/') || !name.endsWith('.md') || /[\\:\x00-\x1f]/.test(name) ||
        name.split('/').some(part => !part || part.startsWith('.') || /[. ]$/.test(part) || part.toLowerCase() === 'hooks')) {
      throw Error('--expected-change 仅允许 skills/ 下的 Markdown 文档，使用 / 分隔：' + name);
    }
    if (expected.has(name)) throw Error('--expected-change 路径重复：' + name);
    expected.set(name, hash.toLowerCase());
  }
  return expected;
}

export function comparePluginFiles(before, after, expected, manifest, reason) {
  const changes = [], errors = [];
  const names = new Set([...Object.keys(before), ...Object.keys(after), ...expected.keys()]);
  for (const name of [...names].sort()) {
    const hash = expected.get(name);
    if (hash) {

      const source = name === 'skills/partner/references/collaboration.md'
        ? 'nxbridge-collaboration.md' : 'plugins/codex/' + name;
      if (manifest.files[source] !== hash) errors.push('声明的摘要与发布清单不符 ' + name);
      else if (after[name] !== hash) errors.push('插件文件与声明的摘要不符 ' + name);
      else if (before[name] === hash) errors.push('声明的文件没有变化 ' + name);
      else changes.push({path: name, beforeSha256: before[name] ?? null, afterSha256: after[name]});
    } else if (!Object.hasOwn(before, name)) errors.push('新增 ' + name);
    else if (!Object.hasOwn(after, name)) errors.push('缺少 ' + name);
    else if (before[name] !== after[name]) errors.push('内容变化 ' + name);
  }
  if (errors.length) throw Error(reason + '\n' + errors.join('\n'));
  return changes;
}
