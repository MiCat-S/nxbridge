
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../verification/',import.meta.url));
const cli=process.env.QUINT_CLI??path.resolve('node_modules/@informalsystems/quint/dist/src/cli.js');
const quint=(...args)=>execFileSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:120000,stdio:['ignore','pipe','inherit']});
assert.equal(quint('--version').trim(),'0.35.0');
const args=process.argv.slice(2),write=args.includes('--write');
const selected=args.filter(arg=>arg!=='--write');
const machines=readdirSync(root,{withFileTypes:true}).filter(dir=>dir.isDirectory()).map(dir=>dir.name);
for(const name of selected)assert.ok(machines.includes(name),name);
assert.ok(machines.length);
for(const name of selected.length?selected:machines){
  const dir=path.join(root,name),spec=path.join(dir,name+'.qnt'),file=path.join(dir,'traces.json');
  const scratch=mkdtempSync(path.join(tmpdir(),'quint-'));
  try{
    const output=quint('test',spec,'--backend=typescript','--max-samples=1','--seed=1','--out-itf',path.join(scratch,'{test}.json'));
    console.log(output);
    const runs={};
    for(const filename of readdirSync(scratch).sort()){
      if(!filename.endsWith('ReplayTest.json'))continue;
      const {states}=JSON.parse(readFileSync(path.join(scratch,filename),'utf8'),(_key,value)=>
        value?.['#bigint']!==undefined?Number(value['#bigint']):value);
      assert.ok(states.length>1,filename);
      runs[filename.slice(0,-'ReplayTest.json'.length)]=states.map(({event,state})=>{
        assert.equal(typeof event,'string');
        assert.ok(state!==undefined);
        return {event,state};
      });
    }
    assert.ok(Object.keys(runs).length,'没有找到 Quint 回放轨迹');
    const specHash=createHash('sha256').update(readFileSync(spec,'utf8').replaceAll('\r\n','\n')).digest('hex');
    const traces={specHash,runs};
    if(write)writeFileSync(file,JSON.stringify(traces,null,2)+'\n');
    else assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),traces,name+' 的规格或轨迹已变更');
  }finally{rmSync(scratch,{recursive:true,force:true});}
}
