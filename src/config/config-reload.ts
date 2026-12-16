import {statSync} from 'node:fs';
import path from 'node:path';
import {BridgeError,describeError} from '../shared/errors.js';
import type {BridgeConfig} from '../types.js';
import type {ConfigurationProblem} from './config-recovery.js';
import {runtimeConfiguration} from './configuration.js';


export class ConfigurationReload {
  private stamp?:string;
  private checkedAt=Number.NEGATIVE_INFINITY;
  private probingError?:string;
  private failedStamp?:string;
  private previous?:BridgeConfig;
  private problem?:ConfigurationProblem;
  private result:{appliedAt?:number;error?:string}={};
  constructor(private home:string,private now=Date.now){this.stamp=this.signature();}
  private signature():string|undefined{
    try{
      const stamp=(name:string)=>{
        try{const stat=statSync(path.join(this.home,name));return[stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs];}
        catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      };
      const user=stamp('config.toml'),managed=stamp('config.managed.toml');
      const legacy=user||managed?undefined:stamp('config.json');
      this.probingError=undefined;return JSON.stringify([user,managed,legacy]);
    }catch(error){this.probingError=describeError(error).slice(0,1200);}
  }

  load():BridgeConfig{
    const current=runtimeConfiguration(this.home,{remember:true,previous:this.previous});
    this.problem=current.problem;
    this.previous=current.fallback==='valid-fields'||current.source==='default'?undefined:current.config;
    return current.config;
  }
  get status(){return{...this.result,...(this.problem?{problem:this.problem,error:this.problem.zh}:{}),...(this.probingError?{error:this.probingError}:{})};}
  private applied(stamp:string|undefined,at?:number):void{
    this.stamp=stamp;this.failedStamp=undefined;this.result={appliedAt:at};
  }
  apply(apply:()=>void):void{

    const current=this.signature();
    apply();this.applied(current,this.now());
    if(this.problem)throw Object.assign(new BridgeError(this.problem.backupFailed?'config_backup_failed':'invalid_config',this.problem.zh),
      {model_message:this.problem.en});
  }
  poll(apply:()=>void|boolean):'unchanged'|'applied'|'failed'{
    const now=this.now();if(now>=this.checkedAt&&now-this.checkedAt<1000)return'unchanged';this.checkedAt=now;
    const previousError=this.probingError,current=this.signature();
    if(current===undefined)return this.probingError===previousError?'unchanged':'failed';
    if(current===this.stamp)return'unchanged';
    try{
      const changed=apply()!==false;
      this.applied(current,changed?now:this.result.appliedAt);
      return this.problem&&!this.problem.backupFailed?'failed':changed?'applied':'unchanged';
    }
    catch(error){
      if(error instanceof BridgeError&&error.code==='invalid_config')this.stamp=current;
      const message=describeError(error).slice(0,1200);
      const repeated=this.failedStamp===current&&this.result.error===message;
      this.failedStamp=current;this.result={...this.result,error:message};return repeated?'unchanged':'failed';
    }
  }
}
