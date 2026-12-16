import { homedir } from 'node:os';
import path from 'node:path';

export const t3DesktopHome = path.join(homedir(), '.t3');
export const t3DesktopLauncher = (home: string) => path.join(home, 'bin', process.platform === 'win32' ? 't3.cmd' : 't3');
export const t3ThreadIdPattern = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,127}$/;

export function nativeT3ThreadId(env = process.env): string | undefined {
  const launcher = env.T3CODE_CLI_PATH, home = env.T3CODE_HOME, id = env.T3CODE_THREAD_ID;
  if (!launcher || !path.isAbsolute(launcher) || path.relative(t3DesktopLauncher(t3DesktopHome), launcher) ||
    home && (!path.isAbsolute(home) || path.relative(t3DesktopHome, home))) return;
  return id && t3ThreadIdPattern.test(id) ? id : undefined;
}

export function t3HookInput(event: Record<string, unknown>): Record<string, unknown> {
  const {nxbridge_t3_thread_id: _, ...input} = event;
  const id = nativeT3ThreadId();
  if (id) input.nxbridge_t3_thread_id = id;
  return input;
}
