import test from 'node:test';
import assert from 'node:assert/strict';
import {capabilitiesOf,knownSessionProfileOptions,profileOptions,profileOptionsShape,sessionProfileOptions} from '../hosts/agy/protocol.js';
import {agy1530Initialize} from './support/agy-acp-1_5_30.js';

test('真实 1.5.30 初始化回执沿用 ACP v1 能力，不把未认证样本当成模型选项目录',()=>{
  assert.deepEqual(capabilitiesOf(agy1530Initialize),{protocolVersion:1,agentVersion:'1.5.30',images:true,loadSession:true,resumeSession:true,closeSession:true});
  assert.equal(knownSessionProfileOptions(agy1530Initialize),false);
  assert.deepEqual(capabilitiesOf({protocol_version:1,agent_info:{version:'1.5.30'},agent_capabilities:{load_session:true,
    prompt_capabilities:{image:true},session_capabilities:{resume:{},close:{}}}}),capabilitiesOf(agy1530Initialize));
});

test('已知的 select 分组和旧 models 目录可解析，不完整或新结构只报告未知',()=>{
  const configOptions=[{id:'model',category:'model',type:'select',currentValue:'gemini-a',options:[{group:'Gemini',options:[{value:'gemini-a',name:'Gemini A'}]}]}];
  assert.equal(knownSessionProfileOptions({configOptions}),true);
  assert.deepEqual(profileOptions(configOptions)?.[0]?.values,[{id:'gemini-a',name:'Gemini A'}]);
  const models={currentModelId:'gemini-a',availableModels:[{modelId:'gemini-a',name:'Gemini A'}]};
  assert.equal(knownSessionProfileOptions({models}),true);
  assert.equal(sessionProfileOptions({models})[0]?.method,'session/set_model');
  assert.equal(knownSessionProfileOptions({configOptions:[{...configOptions[0],type:'future-select'}]}),false);
  const partial={configOptions:[{...configOptions[0],options:[{value:'gemini-a',name:'Gemini A'},{futureValue:'gemini-b'}]}]};
  assert.equal(knownSessionProfileOptions(partial),false);
  assert.equal(profileOptions(partial.configOptions)?.[0]?.valuesKnown,false);
  for(const options of [[],[{...configOptions[0],options:[]}],[{...configOptions[0],options:[{group:'empty',options:[]}]}],
    [{...configOptions[0],options:undefined}]])assert.equal(knownSessionProfileOptions({configOptions:options}),false);
  for(const availableModels of [[],[...models.availableModels,{futureModelId:'gemini-b'}]])
    assert.equal(knownSessionProfileOptions({models:{...models,availableModels}}),false);
});

test('已知模型目录的 snake_case 字段与 camelCase 等价，未猜测的选项结构保持未知',()=>{
  const config_options=[{id:'model',category:'model',type:'select',current_value:'gemini-a',options:[{value:'gemini-b',name:'Gemini B'}]}];
  assert.equal(knownSessionProfileOptions({config_options}),true);
  assert.equal(sessionProfileOptions({config_options})[0]?.current,'gemini-a');
  assert.equal(knownSessionProfileOptions({models:{current_model_id:'gemini-a',available_models:[{model_id:'gemini-a',name:'Gemini A'}]}}),true);
  assert.equal(sessionProfileOptions({models:{current_model_id:'gemini-a',available_models:[{model_id:'gemini-a',name:'Gemini A'}]}})[0]?.values[0]?.id,'gemini-a');
  assert.equal(knownSessionProfileOptions({config_options:[{id:'model',type:'select',current_value:'gemini-a',choices:[{id:'gemini-b'}]}]}),false);
});

test('选项结构诊断只保留结构和固定协议标签，不记录自由文本和凭据值',()=>{
  const shape=profileOptionsShape({configOptions:[
    {id:'model',category:'model',type:'select',currentValue:'gemini-a',description:'PRIVATE-DESCRIPTION',options:[{value:'gemini-a',name:'PRIVATE-MODEL-LABEL'}]},
    {id:'PRIVATE-ID',category:'PRIVATE-CATEGORY',type:'PRIVATE-TYPE',currentValue:'PRIVATE-CREDENTIAL'},
  ],content:'PRIVATE-CONTENT',models:{current_model_id:'PRIVATE-MODEL',available_models:[{model_id:'PRIVATE-MODEL',name:'PRIVATE-LABEL'}]}});
  const encoded=JSON.stringify(shape);
  assert.match(encoded,/"category":"model"/);assert.match(encoded,/currentValue/);assert.match(encoded,/available_models/);
  assert.match(encoded,/"name":"string"/);assert.doesNotMatch(encoded,/PRIVATE-|gemini-a/);
});
