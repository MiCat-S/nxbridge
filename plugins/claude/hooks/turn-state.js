import {startProgress} from './progress.js';



const roots=new WeakMap(),starts=new WeakMap(),floors=new WeakMap(),scopes=new WeakMap(),receipts=new WeakMap();
const firstBindings=new WeakMap();
const key=epoch=>'native-turn:'+epoch;
const timestamp=value=>Number.isFinite(value)&&value>=0;

export function observeTurnFloor(context,floor){
  const epoch=context.binding?.epoch,previous=floors.get(context);
  if(epoch&&Number.isSafeInteger(floor)&&floor>0&&(previous?.epoch!==epoch||floor>previous.floor))
    floors.set(context,{epoch,floor});
}
export const observedTurnFloor=context=>floors.get(context)??null;

let scopeOrder=0;
export const beginScopeRead=()=>++scopeOrder;
export function observeTurnScope(context,scope,order){
  if(!context.binding||typeof scope!=='string'||!scope)return;
  const prior=scopes.get(context);
  if(order>(prior?.order??0)){

    if(prior&&prior.epoch===context.binding.epoch&&prior.scope===scope)prior.order=order;
    else scopes.set(context,{epoch:context.binding.epoch,scope,order,cycle:prior?.cycle});
  }
}
function turnStamp(context){
  const stamp=scopes.get(context);
  return stamp?.epoch===context?.binding?.epoch?stamp:undefined;
}
export const turnScope=context=>turnStamp(context)?.scope;
const inputWindow=context=>({binding:context.binding,floor:observedTurnFloor(context),stamp:turnStamp(context)});

export function firstTurnBinding(context){
  const window=inputWindow(context);
  firstBindings.set(context,window);
  const pending=receipts.get(context.nativeHealth);
  if(pending?.prompt)pending.prompt.scope??=window.stamp?.scope;
  if(pending?.wait)pending.wait.scope??=window.stamp?.scope;
}

export function turnInput(context){
  const initial=context.binding&&inputWindow(context),cycle=scopes.get(context)?.cycle;
  const origin=()=>initial??firstBindings.get(context);
  let sampled,revoked=false;
  const stamp=()=>sampled??origin()?.stamp;
  const sameWindow=()=>{
    const window=origin();
    return !revoked&&cycle===scopes.get(context)?.cycle&&(!window||
      window.binding.key===context.binding?.key&&window.binding.epoch===context.binding?.epoch&&window.floor===observedTurnFloor(context));
  };
  return {sameWindow,
    get scope(){return stamp()?.scope;},
    get floor(){const window=origin();return window?window.floor?.floor??0:undefined;},
    observe(admission,registered){
      if(!sameWindow())return;
      if(admission?.stale)revoked=true;
      const scope=admission?admission.scope:registered;
      if(typeof scope!=='string'||!scope)return;
      const current=turnScope(context);


      if(current!==this.scope&&current!==scope){revoked=true;return;}
      observeTurnScope(context,scope,beginScopeRead());

      if(!revoked&&(admission||!this.scope))sampled=turnStamp(context);
    },
    current(){
      if(!sameWindow())return false;
      const binding=origin()?.binding;

      if(!binding)return true;
      return this.scope?stamp()===turnStamp(context):scopes.get(context)?.epoch!==binding.epoch;
    }};
}
export function turnReceipts(health){
  if(!receipts.has(health))receipts.set(health,{waits:new Set()});
  return receipts.get(health);
}
export function disableTurnReceipts($,context){
  const health=context.nativeHealth,local=receipts.get(health);
  const order=beginScopeRead();
  scopes.set(context,{order,cycle:order,epoch:scopes.get(context)?.epoch});
  if(!local)return;
  local.prompt=local.wait=undefined;

  return persistReceipts($,context,health);
}

function savedReceipts(context,health){
  const local=receipts.get(health),scope=turnScope(context);
  if(!local||!scope)return;
  const prompt=local.prompt?.scope===scope,wait=!health.terminal&&local.wait?.scope===scope;
  const waits=health.terminal?[]:[...local.waits];
  if(!prompt&&!wait&&!waits.length)return;
  const {turnId,lastEventAt,lastProgressAt,waitRevision}=health;
  return{scope,turnId,lastEventAt,lastProgressAt,waitRevision,prompt,wait,waits};
}
function restoredReceipts(context,root){
  const value=root.savedReceipts;
  if(!value||!value.scope||value.scope!==turnScope(context)||root.savedFloor!==(observedTurnFloor(context)?.floor??0)||
    typeof value.turnId!=='string'||!value.turnId||!timestamp(value.lastEventAt)||!timestamp(value.lastProgressAt)||
    !Array.isArray(value.waits)||!value.waits.every(id=>typeof id==='string')||
    (value.wait||value.waits.length)&&!(Number.isSafeInteger(value.waitRevision)&&value.waitRevision>0))return;
  const {scope,turnId,lastEventAt,lastProgressAt,waitRevision,waits}=value;
  const snapshot={turnId,lastEventAt,lastProgressAt,waitRevision,state:waits.length?'needsHuman':'running'};
  return{snapshot,pending:{waits:new Set(waits),prompt:value.prompt?{scope}:undefined,wait:value.wait?{scope}:undefined}};
}
function proof(value){
  if(!value||typeof value.turnId!=='string'||!value.turnId||value.turnId.length>256||
    !timestamp(value.lastEventAt)||!timestamp(value.lastProgressAt)||!['failed','completed','interrupted'].includes(value.completion))return;
  const {turnId,lastEventAt,lastProgressAt,completion,providerFailureKind,imageRejection,loginRejection}=value;
  return {turnId,lastEventAt,lastProgressAt,completion,
    ...(completion==='failed'&&(loginRejection===401||loginRejection==='authentication_failed')?{loginRejection}:{}),
    ...(['rate_limit','billing_error'].includes(providerFailureKind)?{providerFailureKind}:{}),
    ...([400,415,422].includes(imageRejection?.status)?{imageRejection:{status:imageRejection.status}}:{})};
}
function updateStore($,root,value){
  if(!root.epoch)return;
  const name=key(root.epoch);

  root.writes=root.writes.then(async()=>{
    try{if(value)await $.store.set(name,value);else await $.store.delete(name);}catch{}
  });
  return root.writes;
}
async function rootFor($,context){
  let root=roots.get(context);
  if(!root){root={seq:0,writes:Promise.resolve()};roots.set(context,root);}
  const epoch=context.binding?.epoch;
  if(!root.closed&&epoch&&root.epoch!==epoch){
    if(root.epoch){updateStore($,root);root.pending=root.saved=root.savedReceipts=undefined;}
    root.epoch=epoch;root.savedFloor=0;
    root.writes=root.writes.then(async()=>{
      try{
        const saved=await $.store.get(key(epoch));
        if(saved?.sessionId!==context.sessionId||!Number.isSafeInteger(saved.seq)||saved.seq<=0||root.epoch!==epoch)return;

        if(Number.isSafeInteger(saved.turnFloor)&&saved.turnFloor>=0&&saved.turnFloor<saved.seq)root.savedFloor=saved.turnFloor;
        if(saved.seq>root.seq){
          root.seq=saved.seq;root.saved=proof(saved.terminal);
          root.savedReceipts=saved.receipts;
          if(root.saved)root.saved.turnFloor=root.savedFloor;
        }
      }catch{}
    });
  }
  await root.writes;
  return root;
}
function saveTurn($,context,root,health){
  const pending=savedReceipts(context,health);
  return updateStore($,root,{sessionId:context.sessionId,seq:root.seq,turnFloor:health.turnFloor,
    ...(pending?{receipts:pending}:{}),
    ...(root.pending===health||pending?.prompt&&health.terminal?{terminal:proof(health)}:{})});
}
export function persistReceipts($,context,health){
  const root=roots.get(context);
  if(root&&!root.closed&&root.epoch===context.binding?.epoch&&context.nativeHealth===health&&root.seq===health.turnSeq)
    return saveTurn($,context,root,health);
}
async function allocateTurn($,context,health,provisional){
  let root=await rootFor($,context);
  if(!root.epoch&&context.binding)root=await rootFor($,context);
  if(root.closed||context.nativeHealth!==health||root.epoch!==context.binding?.epoch)return;
  root.saved=root.savedReceipts=undefined;
  if(root.pending!==health)root.pending=undefined;

  health.turnFloor=Math.max(health.turnFloor,root.savedFloor??0);
  health.turnSeq=root.seq=Math.max(provisional??Date.now(),root.seq+1,health.turnFloor+1);

  const pending=receipts.get(health);
  if(pending?.wait)pending.wait.scope??=turnScope(context);
  await saveTurn($,context,root,health);
  if(!root.closed&&context.nativeHealth===health)return health;
}

export function bindRootProgress($,context){
  const root=roots.get(context),health=context.nativeHealth;
  if(!root||root.closed||root.epoch||!context.binding||!health?.turnSeq||!starts.has(health))return;
  root.seq=0;
  const bound=allocateTurn($,context,health,health.turnSeq);
  starts.set(health,bound);
  return bound;
}
export function startRootProgress($,context,turnId,floor=observedTurnFloor(context)){

  startProgress(context,turnId);
  const health=context.nativeHealth;
  if(!starts.has(health)){
    if(health.turnSeq!==undefined)return health;
    health.turnFloor=floor&&floor.epoch===context.binding?.epoch?floor.floor:0;
    starts.set(health,allocateTurn($,context,health));
  }
  return starts.get(health);
}
export const turnStarted=health=>starts.get(health);
export async function terminalReceipt($,context,health,ok){
  const root=await rootFor($,context);
  if(root.closed||context.nativeHealth!==health||health.turnSeq!==root.seq)return;
  const pending=ok?undefined:health;
  const local=receipts.get(health);
  if(root.pending===pending&&!local?.prompt&&!local?.wait&&!local?.waits.size)return;
  if(local){local.waits.clear();local.wait=undefined;}
  root.pending=pending;
  await saveTurn($,context,root,health);
}
export function pendingTerminal(context){
  const root=roots.get(context);
  return root?.pending===context.nativeHealth&&(!root?.epoch||root.epoch===context.binding?.epoch)?root?.pending:undefined;
}
export function hasPendingTurnReceipts(context){
  const local=receipts.get(context.nativeHealth);
  return !!(local?.prompt||local?.wait||pendingTerminal(context));
}
export async function restoreTerminal($,context){

  if(context.nativeHealth||!context.binding)return;
  const root=await rootFor($,context);
  if(root.closed||context.nativeHealth||root.epoch!==context.binding?.epoch)return;
  const restored=restoredReceipts(context,root);
  if(!root.saved&&!restored)return;
  const snapshot=root.saved?{...root.saved,terminal:true,state:root.saved.completion==='failed'?'failed':'ready'}:restored.snapshot;
  context.nativeHealth={...snapshot,turnSeq:root.seq,turnFloor:root.savedFloor,source:'native-mod',tools:[]};
  if(restored&&restored.snapshot.turnId===snapshot.turnId)receipts.set(context.nativeHealth,restored.pending);
  root.saved=root.savedReceipts=undefined;
}
export async function endRootProgress($,context){
  const root=roots.get(context)??{epoch:context.binding?.epoch,writes:Promise.resolve()};
  if(root.closed)return;
  roots.set(context,root);
  root.closed=true;
  root.pending=root.saved=root.savedReceipts=undefined;
  await updateStore($,root);
}
