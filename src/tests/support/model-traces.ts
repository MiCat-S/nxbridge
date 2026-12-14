import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

interface ModelFrame<State>{
  event:string;
  state:State;
}


export function modelTraces<State>(machine:string){
  const dir=new URL('../../../verification/'+machine+'/',import.meta.url);
  const spec=readFileSync(new URL(machine+'.qnt',dir),'utf8').replaceAll('\r\n','\n');
  const traces=JSON.parse(readFileSync(new URL('traces.json',dir),'utf8')) as {
    specHash:string;runs:Record<string,ModelFrame<State>[]>;
  };
  assert.equal(traces.specHash,createHash('sha256').update(spec).digest('hex'),machine+' 的回放轨迹与规格不一致');
  assert.ok(Object.keys(traces.runs).length);
  return Object.entries(traces.runs);
}
