import {randomUUID} from 'node:crypto';
import {chmodSync,statSync} from 'node:fs';
import {createServer,type Socket} from 'node:net';
import path from 'node:path';
import {checkPrivateSocketDirectory} from '../../shared/local-paths.js';
import type {AgyHolderFlight,AgyHolderLease} from './holder-stream.js';
import {
  AGY_HOLDER_PROTOCOL,agyHolderAddress,agyProof,matchesProof,receiveFrames,sendFrame,
  type AgyAttach,type AgyBrokerIdentity,type AgyHolderDescriptor,type AgyHolderOperation,
} from './holder-transport-channel.js';
import {AgyNativeHolder} from './holder-transport-native.js';
import {agyUninstalled,archiveIfDisabled} from './holder-archive.js';
import type {AgyStdio} from './stdio.js';

export {agyHolderAddress,type AgyBrokerIdentity,type AgyHolderDescriptor} from './holder-transport-channel.js';

interface ServeOptions extends AgyHolderDescriptor {
  wire:AgyStdio;
  authorize:(broker:AgyBrokerIdentity)=>boolean;
  onClosed:()=>void;
  accepted?:()=>void;
  idleMs?:number;
  uninstallCheckMs?:number;
}
interface Client extends AgyHolderLease {
  socket:Socket;
  broker:AgyBrokerIdentity;
  stale:boolean;
  sent?:number;
  progress?:AgyHolderFlight;
}


export async function serveAgyHolder(options:ServeOptions):Promise<{close():Promise<void>}>{
  const {wire,generation,buildId,authorize}=options;
  const address=agyHolderAddress(options.home,generation);
  if(process.platform!=='win32'&&!checkPrivateSocketDirectory(path.dirname(address)))throw new Error('缺少专属套接字目录。');
  const sockets=new Set<Socket>();
  let current:Client|undefined,accepted=false,paused=false;
  let idle:NodeJS.Timeout|undefined,closing:Promise<void>|undefined;
  let uninstalling=false,archived=false,stoppingNative=false;
  let retryClose:NodeJS.Timeout|undefined;
  let retryStop:NodeJS.Timeout|undefined,uninstallWatch:NodeJS.Timeout|undefined;
  let observedSetup:string|undefined;
  const native=new AgyNativeHolder(wire,options.scope,generation,changed);
  const {stream}=native;


  function stopNative():void{
    if(stoppingNative||closing)return;
    stoppingNative=true;
    void wire.close().catch(()=>{
      stoppingNative=false;
      retryStop=setTimeout(stopNative,5000);
    });
  }

  function checkUninstall():void{
    if(closing||uninstalling)return;
    try{
      const stat=statSync(path.join(options.home,'setup-state.json'),{bigint:true,throwIfNoEntry:false});
      const stamp=stat&&[stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
      if(!stamp||stamp===observedSetup)return;
      const disabled=agyUninstalled(options.home);
      if(!disabled){if(disabled===false)observedSetup=stamp;return;}

      void close(undefined,true).catch(()=>{});
    }catch{                       }
  }

  function changed():void{
    if(closing||uninstalling||retryClose)return;
    const state=stream.state;
    if(state.closed)stopNative();
    const backpressured=!state.closed&&state.backpressured;
    if(paused!==backpressured){
      paused=backpressured;
      if(paused)wire.child.stdout?.pause();else wire.child.stdout?.resume();
    }
    if(!current){

      if(accepted&&state.closed&&!state.lastCommand&&!native.sessionId){void close().catch(()=>{});return;}
      const {idle:drained}=native.lifetime(false);
      if(!accepted||!drained){
        clearTimeout(idle);idle=undefined;
      }else if(!idle){
        idle=setTimeout(()=>{
          idle=undefined;
          if(current||closing)return;
          if(native.lifetime(false,true).idle)void close().catch(()=>{});
        },drained&&state.closed?0:options.idleMs??15*60_000);
      }
      return;
    }
    const client=current;
    if(client.socket.writableNeedDrain||client.socket.destroyed)return;
    const event=stream.peek(client);
    if(event&&client.sent!==event.seq){
      client.sent=event.seq;
      sendFrame(client.socket,{type:'event',event});
    }else if(!event&&stream.active?.activity&&client.progress!==stream.active){
      client.progress=stream.active;
      sendFrame(client.socket,{type:'progress',flight:client.progress});
    }
  }

  function close(reply?:{socket:Socket;rpc:number},archive=false):Promise<void>{
    if(closing)return closing;
    uninstalling||=archive;
    clearTimeout(retryClose);
    clearTimeout(idle);idle=undefined;

    closing=Promise.resolve().then(async()=>{

      if(uninstalling&&!archived){
        wire.disconnect();
        if(!archiveIfDisabled(options,native)){

          uninstalling=false;closing=undefined;changed();return;
        }
        archived=true;
      }
      await wire.close();
      clearTimeout(retryStop);
      clearInterval(uninstallWatch);
      if(reply&&!reply.socket.destroyed){
        const {socket,rpc}=reply;

        const deadline=setTimeout(()=>socket.destroy(),1000);
        socket.once('close',()=>clearTimeout(deadline));
        socket.end(JSON.stringify({type:'answer',rpc,value:true})+'\n');
      }
      for(const socket of sockets)if(socket!==reply?.socket)socket.destroy();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
      options.onClosed();
    }).catch(error=>{
      closing=undefined;
      reply?.socket.destroy();
      if(uninstalling||!stream.state.lastCommand&&stream.state.closed&&!current){
        stopNative();
        retryClose=setTimeout(()=>{retryClose=undefined;void close().catch(()=>{});},5000);
      }
      else changed();
      throw error;
    });
    return closing;
  }

  function operate(client:Client,rpc:number,operation:AgyHolderOperation):void{
    const {socket}=client;
    if(closing||uninstalling||client!==current||!Number.isSafeInteger(rpc)||!authorize(client.broker)){socket.destroy();return;}
    const answer=(value:unknown)=>sendFrame(socket,{type:'answer',rpc,value});
    switch(operation.op){
      case 'query':answer(stream.query(client,operation.id));break;
      case 'idle':answer(operation.sessionId===native.sessionId&&operation.ack===stream.state.ack&&
        !stream.state.closed&&native.lifetime(client.stale).idle);break;
      case 'inbound':answer(stream.requestValue(operation.seq)?.inbound);break;
      case 'submit':answer(native.submit(client,operation.id,operation.command,client.stale));break;
      case 'confirm':answer(client.sent===operation.seq&&stream.acknowledge(client,operation.seq));break;
      case 'retire':
      case 'close':{
        if(operation.op==='close'&&operation.rearm&&!native.canRearm(operation.rearm)){
          answer('busy');
          break;
        }
        const policy=native.lifetime(client.stale);
        if(operation.op==='retire'&&native.retireEnded(operation.endedSession))policy.canRetire=true;
        const result=stream.stop(client,operation,policy);
        if(result!=='stop'){

          if(result==='interrupt')stopNative();
          answer(operation.op==='retire'?{reason:result}:false);
          break;
        }
        void close({socket,rpc}).catch(()=>{});
        break;
      }
      default:socket.destroy();
    }
  }

  const server=createServer(socket=>{
    if(closing||uninstalling){socket.destroy();return;}
    sockets.add(socket);
    const challenge={version:AGY_HOLDER_PROTOCOL,generation,lease:stream.state.lease,nonce:randomUUID()};
    const timer=setTimeout(()=>socket.destroy(),5000);
    let client:Client|undefined;
    socket.on('close',()=>{
      sockets.delete(socket);clearTimeout(timer);
      if(client&&current===client){current=undefined;stream.detach(client);}
    });
    socket.on('drain',changed);
    receiveFrames(socket,()=>!!client,frame=>{
      if(client){
        if(frame.lease!==client.lease||frame.generation!==generation){socket.destroy();return;}
        operate(client,frame.rpc as number,frame.operation as AgyHolderOperation);
        return;
      }
      const attach=frame.attach as AgyAttach;
      if(closing||uninstalling||frame.version!==AGY_HOLDER_PROTOCOL||!['control','evidence','departed'].includes(attach.access)||
        !matchesProof(frame.proof,agyProof('broker',options,challenge,attach))||!authorize(attach.broker)){
        socket.destroy();return;
      }
      const snapshot=native.attach(challenge,attach.access,buildId);
      if(!snapshot){socket.destroy();return;}
      clearTimeout(timer);clearTimeout(idle);idle=undefined;
      current?.socket.destroy();
      client=current={generation,lease:snapshot.lease,socket,broker:attach.broker,stale:attach.currentBuildId!==buildId};
      sendFrame(socket,{type:'attached',proof:agyProof('holder',options,challenge,attach),snapshot});
      if(!accepted){accepted=true;options.accepted?.();}
    });
    sendFrame(socket,challenge);
  });

  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    const ready=()=>{
      server.off('error',reject);
      try{
        if(process.platform!=='win32')chmodSync(address,0o600);
        resolve();
      }catch(error){server.close();reject(error);}
    };

    const pending=process.platform==='win32'?process.env.NODE_PENDING_PIPE_INSTANCES:undefined;
    if(pending!==undefined)delete process.env.NODE_PENDING_PIPE_INSTANCES;
    try{server.listen({path:address,exclusive:true},ready);}
    finally{if(pending!==undefined)process.env.NODE_PENDING_PIPE_INSTANCES=pending;}
  });

  uninstallWatch=setInterval(checkUninstall,options.uninstallCheckMs??5000);
  return{close:()=>{
    if(!agyUninstalled(options.home))return close();
    return close(undefined,true);
  }};
}
