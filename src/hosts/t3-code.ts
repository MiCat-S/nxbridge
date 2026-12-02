import path from 'node:path';
import { z } from 'zod';
import { executeContainedCommand } from '../process/contained-command.js';
import { t3DesktopHome, t3DesktopLauncher, t3ThreadIdPattern } from '../shared/t3-thread.js';

export const t3ThreadIdSchema = z.string().regex(t3ThreadIdPattern);
const threadResponse = z.object({
  thread: z.object({threadId: z.string(), archived: z.boolean(), settled: z.boolean(), relationshipToParent: z.string().nullable().optional()}),
});
export type T3ThreadCompletion = 'archived' | 'settled';

export function t3ThreadCompletion(stdout: string, threadId: string): T3ThreadCompletion | undefined {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return; }
  const thread = threadResponse.safeParse(value).data?.thread;
  if (thread?.threadId !== threadId) return;
  if (thread.archived) return 'archived';
  // T3 parents can keep sending work to a settled subagent without unsetting its flag.
  if (thread.settled && thread.relationshipToParent !== undefined && thread.relationshipToParent !== 'subagent') return 'settled';
}

export async function readT3ThreadCompletion(threadId: string, home: string, desktopHome = t3DesktopHome): Promise<T3ThreadCompletion | undefined> {
  const env = {...process.env, T3CODE_HOME: desktopHome};
  const launcher = t3DesktopLauncher(desktopHome);
  const options = {home, env, timeout: 5000, maxBuffer: 256 * 1024};
  try {
    // The installed Windows launcher is a batch file. Keep its arguments out of shell source.
    const {stdout} = process.platform === 'win32'
      ? await executeContainedCommand(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        '[Console]::OutputEncoding = [Text.Encoding]::UTF8; & $env:NXBRIDGE_T3_LAUNCHER thread show $env:NXBRIDGE_T3_THREAD --json --messages 0; exit $LASTEXITCODE',
      ], {...options, env: {...env, NXBRIDGE_T3_LAUNCHER: launcher, NXBRIDGE_T3_THREAD: threadId}})
      : await executeContainedCommand(launcher, ['thread', 'show', threadId, '--json', '--messages', '0'], options);
    return t3ThreadCompletion(stdout, threadId);
  } catch {
    // A missing launcher, offline server, or deleted thread cannot verify completion.
    return undefined;
  }
}
