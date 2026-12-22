import { z } from 'zod';
import {generationFormat,probeProcesses,processGeneration} from '../process/process.js';
import {BridgeError} from '../shared/errors.js';

export const terminalOriginSchema=z.object({pid:z.number().int().positive(),procStart:z.string().min(1),tty:z.boolean()});
export type TerminalOrigin=z.infer<typeof terminalOriginSchema>;
export type CliProcess=Pick<TerminalOrigin,'pid'|'procStart'>;


export async function terminalOrigin():Promise<TerminalOrigin>{
  const identity=await processGeneration(process.pid);
  return{pid:identity.pid,procStart:identity.startedAt,tty:process.stdin.isTTY===true};
}

export async function requireRestartProcess(origin:CliProcess):Promise<void>{
  if((await probeProcesses([{...origin,generationFormat}]))[0]!=='alive')
    throw new BridgeError('process_identity_unknown','无法核实这次重启命令的进程，未停止后台。请重新运行提示中的命令。');
}
