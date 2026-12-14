import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {WindowsIdentitySession,WindowsIdentityTimeout} from '../process/windows/windows-identity-session.js';

function fixture(t:TestContext){
  let now=0;
  t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['setTimeout']});
  const tick=(ms:number)=>{now+=ms;t.mock.timers.tick(ms);};
  const launch=()=>{

    const lines:string[]=[];
    const stdin=Object.assign(new EventEmitter(),{write:(line:string)=>{lines.push(line);return true;}});
    return Object.assign(new EventEmitter(),{stdin,lines,stdout:new PassThrough(),stderr:new PassThrough(),kill:t.mock.fn(()=>true)});
  };
  const session=new WindowsIdentitySession('unused',launch as any);
  t.after(()=>session.close());
  const start=()=>{
    const child:ReturnType<typeof launch>=(session as any).start('fixture');
    const commands=()=>child.lines.splice(0).flatMap(line=>line.trimEnd().split('\n'));
    const reply=(id:number,result:unknown)=>child.stdout.emit('data',JSON.stringify({id,result})+'\n');
    return{child,commands,reply};
  };
  return{session,start,tick};
}

const identity=(pid:number)=>({pid,parentPid:0,image:'codex.exe',launchImage:'codex.exe',procStart:'1',procStartTicks:'1',commandLine:'codex'});

test('常驻助手的静默计时扣除空闲，迟到响应推进计时但不能复用身份',async t=>{
  const {session,start,tick}=fixture(t),{child,reply}=start();
  const warm=session.read(1);reply(1,identity(1));await warm;
  tick(6000);
  const long=session.read(2,12000);
  const first=assert.rejects(session.read(3,100),WindowsIdentityTimeout);
  tick(100);await first;
  assert.equal(child.kill.mock.callCount(),0);
  tick(4800);reply(3,identity(3));
  const second=assert.rejects(session.read(3,200),WindowsIdentityTimeout);
  tick(200);await second;
  assert.equal(child.kill.mock.callCount(),0);
  reply(4,identity(3));reply(2,identity(2));assert.equal((await long).pid,2);
  const stalled=Promise.all([10000,5100].map(timeout=>assert.rejects(session.read(4,timeout),WindowsIdentityTimeout)));
  tick(5100);await stalled;assert.equal(child.kill.mock.callCount(),1);
});

test('单独一次短超时不触发冷启动，持续无回应才回收并逐次延长冷却',async t=>{
  const {session,start,tick}=fixture(t),{child,reply}=start();
  const late=assert.rejects(session.read(1,50),WindowsIdentityTimeout);
  tick(50);await late;tick(4000);reply(1,identity(1));tick(2000);
  assert.equal(child.kill.mock.callCount(),0);
  for(const cooldown of [0,0,5000,10000,20000,30000,30000]){
    const active=start(),pending=assert.rejects(session.read(2,50),WindowsIdentityTimeout);
    tick(50);await pending;tick(4949);assert.equal(active.child.kill.mock.callCount(),0);
    tick(1);assert.equal(active.child.kill.mock.callCount(),1);
    if(cooldown){
      assert.equal(session.takeSingleShot(),true);assert.equal(session.takeSingleShot(),false);
      tick(cooldown-1);assert.throws(start,{code:'hook_identity_unavailable'});tick(1);
    }
  }
});

test('其他回复不能无限延长悬挂查询占用的槽位，排空后回收',async t=>{
  const {session,start,tick}=fixture(t),{child,reply}=start();
  const hung=assert.rejects(session.probe([1],50),{code:'process_census_incomplete'});
  tick(50);await hung;
  for(let id=2;id<=4;id++){
    const other=session.read(id,5000);tick(3500);
    assert.equal(child.kill.mock.callCount(),0);
    reply(id,identity(id));await other;
  }
  assert.equal(child.kill.mock.callCount(),1);
});

test('批量查询为 hook 留出执行槽，超时不提前释放在途槽，排队不重置预算',async t=>{
  const {session,start,tick}=fixture(t),{commands,reply}=start();
  const first=assert.rejects(session.probe([1],50),{code:'process_census_incomplete'});
  const second=session.ancestors(2,1,1000);
  const third=assert.rejects(session.probe([3],100),{code:'process_census_incomplete'});
  const fourth=session.probe([4],1000),hook=session.read(5,200,true);
  assert.deepEqual(commands(),['1 probe 1','2 ancestors 2 1','5 codex-hook 5']);
  tick(50);await first;
  reply(5,identity(6));assert.equal((await hook).pid,6);
  tick(50);await third;assert.deepEqual(commands(),[]);
  reply(1,[{pid:1,missing:true}]);assert.deepEqual(commands(),['4 probe 4']);
  reply(4,[{pid:4,generation:'42'}]);assert.deepEqual(await fourth,[{pid:4,generation:'42'}]);
  reply(2,{complete:true,reason:'missing',ancestors:[]});assert.equal((await second).reason,'missing');
});

test('助手按次数和存活期排空轮换，空闲时释放，旧管道退出不影响后续请求',async t=>{
  const {session,start,tick}=fixture(t),first=start();
  (session as any).sent=4095;
  const a=session.read(1),b=session.read(2);
  first.reply(1,identity(1));await a;assert.equal(first.child.kill.mock.callCount(),0);
  first.reply(2,identity(2));await b;assert.equal(first.child.kill.mock.callCount(),1);
  const second=start(),c=session.read(3,2000000);
  first.child.emit('exit',1);tick(1800000);assert.equal(second.child.kill.mock.callCount(),0);
  second.reply(3,identity(3));await c;assert.equal(second.child.kill.mock.callCount(),1);
  const idle=start();tick(120000);assert.equal(idle.child.kill.mock.callCount(),1);
  const active=start(),d=session.read(4);
  active.reply(4,identity(4));assert.equal((await d).pid,4);
});
