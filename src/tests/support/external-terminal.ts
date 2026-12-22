import {terminalOrigin,type TerminalOrigin} from '../../hosts/user-origin.js';


export async function withCliProcess(run:(value:TerminalOrigin)=>Promise<void>){
  await run({...await terminalOrigin(),tty:false});
}
