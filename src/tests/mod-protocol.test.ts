import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { modContextSchema, modResponse, modInput } from '../integration/mod/mod-protocol.js';
import { modQuestionControlSchema } from '../integration/mcp/question-control-protocol.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';

test('原生 Mod 宿主 API 只直接调用，不读取能力对象或方法值',()=>{

  const invalidReads=(name:string,source:string)=>{
    const ast=ts.createSourceFile(name,source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS),invalid:string[]=[];
    const visit=(node:ts.Node)=>{
      if((ts.isPropertyAccessExpression(node)||ts.isElementAccessExpression(node))&&ts.isIdentifier(node.expression)&&node.expression.text==='$'){
        const member=node.parent;
        const direct=ts.isPropertyAccessExpression(node)&&!node.questionDotToken&&ts.isPropertyAccessExpression(member)&&!member.questionDotToken;

        const metadata=direct&&node.name.text==='plugin'&&member.name.text==='root';
        const called=direct&&ts.isCallExpression(member.parent)&&member.parent.expression===member&&!member.parent.questionDotToken;
        if(!metadata&&!called)invalid.push(name+':'+(ast.getLineAndCharacterOfPosition(node.getStart(ast)).line+1)+' '+node.getText(ast));
      }
      ts.forEachChild(node,visit);
    };
    visit(ast);return invalid;
  };
  assert.deepEqual(invalidReads('允许.js',`await $.http.fetch(url); await $.clock.now(); const root=$.plugin.root; const text="typeof $.http"; // $.http?.fetch`),[]);
  for(const source of ['typeof $.http','typeof $.http.fetch','$.http?.fetch(url)','const api=$.http','const fetch=$.http.fetch','$["http"].fetch(url)'])assert.equal(invalidReads('拒绝.js',source).length,1,source);
  const directory=path.join(PACKAGE_ROOT,'plugins/claude/hooks');
  const invalid=readdirSync(directory).filter(name=>name.endsWith('.js')).flatMap(name=>invalidReads(name,readFileSync(path.join(directory,name),'utf8')));
  assert.deepEqual(invalid,[],'原生宿主不能编译这些 API 属性读取');
});

test('Mod 标准输入支持长正文和跨块 UTF-8，旧 argv 兼容，输入限额保持 2 MiB',async()=>{
  const input={operation:'send',message:'回复'.repeat(20000),auto_reply_to:'source',auto_reply_text:'中文证据'.repeat(20000)},raw=JSON.stringify(input),bytes=Buffer.from(raw,'utf8');
  const chunks=async function*(){for(let offset=0;offset<bytes.length;offset+=65537)yield bytes.subarray(offset,offset+65537);};
  assert.deepEqual(await modInput('-',chunks()),input);assert.deepEqual(await modInput(raw),input);assert.deepEqual(await modInput(undefined),{});
  const limit=2*1024*1024,boundary=Buffer.from(JSON.stringify('x'.repeat(limit-2)));
  assert.equal((await modInput('-',(async function*(){yield boundary;})()) as string).length,limit-2);
  await assert.rejects(modInput('-',(async function*(){yield boundary;yield Buffer.from(' ');})()),{code:'input_too_large'});
  await assert.rejects(modInput('-',(async function*(){yield Buffer.from('{');})()),SyntaxError);
});

test('问答和普通 Mod 调用共享完整上下文；宿主权限观察仍需校验',()=>{
  const context={sessionId:'current',inbox:'native-inbox',contextStart:true,contextReason:'switch',binding:{key:'window',epoch:'epoch'},nativeSession:{transcriptPath:'/native/current.jsonl',interactive:false},nativePermission:{mode:'default',observedAt:100},nativeDecision:{bash:'ask',observedAt:100},nativeInbound:{policy:'default',dialogExpiry:'5m',dialogTimeoutMs:5000,observedAt:101}};
  assert.deepEqual(modContextSchema.strict().parse(context),context);
  assert.equal(modContextSchema.strict().parse({...context,manual_reload:true}).manual_reload,true);
  assert.equal(modContextSchema.strict().safeParse({...context,manual_reload:'true'}).success,false);
  const neutral={...context,neutral_rules_capability:1,neutral_rules_revision:'mr:current'};
  assert.deepEqual(modContextSchema.strict().parse(neutral),neutral);
  const gap={...context,neutral_rules_gap:{code:'unsupported_engine',version:'2.1.329'}};
  assert.deepEqual(modContextSchema.strict().parse(gap),gap);
  assert.equal(modContextSchema.strict().safeParse({...gap,neutral_rules_gap:{code:'invented'}}).success,false);
  assert.equal(modContextSchema.strict().safeParse({...neutral,neutral_rules_capability:2}).success,false);
  assert.equal(modContextSchema.strict().safeParse({...context,nativePermission:{mode:'default',observedAt:-1}}).success,false);
  assert.equal(modContextSchema.strict().safeParse({...context,nativeDecision:{bash:'allow',observedAt:-1}}).success,false);
  assert.equal(modContextSchema.strict().safeParse({...context,nativeInbound:{policy:'reject',observedAt:101}}).success,false);
  assert.equal(modContextSchema.strict().safeParse({...context,actor:{host:'claude'}}).success,false);
  assert.equal(modContextSchema.strict().safeParse({...context,nativeSession:{interactive:'false'}}).success,false);
});

test('原生 Mod 的上下文构造和顶层写入必须已在共享协议声明',()=>{
  const directory=path.join(PACKAGE_ROOT,'plugins/claude/hooks'),declared=new Set(Object.keys(modContextSchema.shape)),invalid:string[]=[];
  const context=(node:ts.Node)=>ts.isIdentifier(node)&&['context','active'].includes(node.text)||ts.isPropertyAccessExpression(node)&&node.name.text==='context';
  for(const name of readdirSync(directory).filter(name=>name.endsWith('.js'))){
    const ast=ts.createSourceFile(name,readFileSync(path.join(directory,name),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
    const field=(key:string,node:ts.Node)=>{if(!declared.has(key))invalid.push(name+':'+(ast.getLineAndCharacterOfPosition(node.getStart(ast)).line+1)+' '+key);};
    const object=(node:ts.Node)=>{if(ts.isObjectLiteralExpression(node))for(const property of node.properties){
      if(ts.isPropertyAssignment(property)||ts.isShorthandPropertyAssignment(property)){
        const key=property.name;if(ts.isIdentifier(key)||ts.isStringLiteral(key))field(key.text,key);
      }
    }};
    const visit=(node:ts.Node)=>{
      if(ts.isBinaryExpression(node)&&node.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&node.operatorToken.kind<=ts.SyntaxKind.LastAssignment){
        const target=node.left;
        if(ts.isPropertyAccessExpression(target)&&context(target.expression))field(target.name.text,target);
        if(ts.isElementAccessExpression(target)&&context(target.expression)){
          if(ts.isStringLiteral(target.argumentExpression))field(target.argumentExpression.text,target);
          else invalid.push(name+': 动态上下文写入无法核验 '+target.getText(ast));
        }
      }
      if(ts.isVariableDeclaration(node)&&context(node.name)&&node.initializer)object(node.initializer);
      if(ts.isCallExpression(node)&&node.expression.getText(ast)==='Object.assign'&&node.arguments[0]&&context(node.arguments[0]))for(const argument of node.arguments.slice(1))object(argument);
      ts.forEachChild(node,visit);
    };
    visit(ast);
  }
  assert.deepEqual(invalid,[],'本地簿记应放到上下文之外；跨入口字段必须在共享协议声明');
});

test('升级后旧 Mod 仍直接读到已保存的消息 ID，新 Mod 保留上下文租约',()=>{
  const saved={message_id:'original',persisted:true,status:'queued'},context={sessionId:'current',binding:{key:'window',epoch:'epoch'}};
  const legacy=modResponse({},saved,context) as typeof saved;
  assert.equal(legacy.message_id,'original');assert.equal(legacy.persisted,true);
  for(const input of [{contextStart:true},{contextStart:false},{binding:context.binding}]){
    const modern=modResponse(input,saved,context) as {value:typeof saved;context:typeof context};
    assert.deepEqual(modern.value,saved);assert.deepEqual(modern.context,context);
  }
});

test('问答入口丢弃未知字段，操作、租约、身份和权限仍严格校验',()=>{
  const input={operation:'origin',sessionId:'current',inbox:'native-inbox',message_id:'source',binding:{key:'window',epoch:'epoch'},
    nativeHealth:{turnId:'turn',state:'running',lastProgressAt:100,lastEventAt:100,tools:[],claudeRateLimits:{at:90,windows:[{type:'five_hour',percentUsed:42.5}]}}};
  assert.deepEqual(modQuestionControlSchema.parse(input),input);
  assert.equal(modQuestionControlSchema.parse({...input,manual_reload:false}).manual_reload,false);
  assert.equal(modQuestionControlSchema.parse({...input,manual_reload:'false'}).manual_reload,undefined);
  const observed=modQuestionControlSchema.parse({...input,room_capability:9,
    nativeProfile:{runtimeEffort:'high',observedAt:110,extra:1},neutral_rules_gap:{code:'future'}});
  assert.deepEqual(observed.nativeProfile,{runtimeEffort:'high',observedAt:110});
  assert.equal(observed.room_capability,undefined);
  assert.equal(observed.neutral_rules_gap,undefined);
  assert.equal(modQuestionControlSchema.safeParse({...input,nativeSession:{interactive:'no'}}).success,false);
  assert.deepEqual(modQuestionControlSchema.parse({...input,actor:{host:'codex'},composer_credential:'forged',extra:true}),input);
  for(const extra of [{operation:'other'},{binding:{epoch:'invalid'}},{sessionId:5},{form_lease:false},
    {nativePermission:{mode:'default',observedAt:-1}},{nativeInbound:{policy:'other',observedAt:100}}]){
    assert.equal(modQuestionControlSchema.safeParse({...input,...extra}).success,false,JSON.stringify(extra));
  }
});

test('分块问答保留有效额度窗口和测量时间，坏观察不影响其余上下文',async()=>{
  const current={operation:'user',version:1,sessionId:'current',inbox:'native-inbox',turn_id:'turn',questions:[{question:'中文问题'}],
    nativeHealth:{turnId:'turn',state:'running',lastProgressAt:100,lastEventAt:100,tools:[],claudeRateLimits:{at:90,windows:[]}}};

  const legacy={...current,claudeRateLimits:{at:200,windows:[],actor:{host:'codex'},nativePermission:{mode:'bypassPermissions'}}};
  const bytes=Buffer.from(JSON.stringify(legacy),'utf8'),chunks=async function*(){for(let offset=0;offset<bytes.length;offset+=7)yield bytes.subarray(offset,offset+7);};
  assert.deepEqual(modQuestionControlSchema.parse(await modInput('-',chunks())),current);
  const good={type:'five_hour',percentUsed:42},bad={type:'day',percentUsed:-1};
  for(const input of [current,legacy]){
    const reading={...input.nativeHealth,claudeRateLimits:{at:90,windows:[bad,good,null]}};
    const parsed=modQuestionControlSchema.parse({...input,nativeHealth:reading});
    assert.deepEqual(parsed.nativeHealth,{...current.nativeHealth,claudeRateLimits:{at:90,windows:[good]}});
    assert.equal(reading.claudeRateLimits.windows.length,3);
    const partial=modQuestionControlSchema.parse({...input,nativeHealth:{...reading,claudeRateLimits:{at:-1,windows:[]}}});
    assert.equal(partial.nativeHealth?.turnId,'turn');assert.equal(partial.nativeHealth?.claudeRateLimits,undefined);
    const dropped=modQuestionControlSchema.parse({...input,nativeHealth:{state:'invented'},nativeProfile:{model:1}});
    assert.equal(dropped.nativeHealth,undefined);assert.equal(dropped.nativeProfile,undefined);
    assert.deepEqual(dropped.questions,current.questions);
  }
});
