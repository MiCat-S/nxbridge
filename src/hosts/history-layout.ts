import type {Host} from '../types.js';

export const historyStores={
  codex:['sessions','archived_sessions'],
  claude:['projects'],
  agy:[],
} as const satisfies Record<Host,readonly string[]>;


export const zstdRolloutPath=(file:string)=>file.endsWith('.jsonl.zst');
export function codexRolloutPath(file:string):string{
  return zstdRolloutPath(file)?file.slice(0,-4):file;
}

export function matchesCodexRollout(base:string,sessionId:string,flat:boolean):boolean{
  const name=codexRolloutPath(base);
  return flat&&name===sessionId+'.jsonl'||name.startsWith('rollout-')&&name.endsWith('-'+sessionId+'.jsonl');
}
