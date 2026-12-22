import path from 'node:path';
import type {Host} from '../types.js';

export const nativeVersion=/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;
export const standaloneClaude=/^(.*)\/\.local\/share\/claude\/versions\/([^/]+)$/;

export function isStandaloneClaudeImage(image:string):boolean{
  const location=path.posix.isAbsolute(image)?standaloneClaude.exec(image):undefined;
  return !!location&&nativeVersion.test(location[2]!);
}
export const isClaudeNpmEntry=(image:string)=>path.posix.isAbsolute(image)&&image.endsWith('/@anthropic-ai/claude-code/cli.js');
export function isRenamedWindowsHostImage(image:string,host:Host):boolean{
  const name=path.win32.basename(image),prefix=host+'.exe.old.';
  return name.toLowerCase().startsWith(prefix)&&/^\d+$/.test(name.slice(prefix.length));
}

export function isCodexForegroundImage(image:string):boolean{
  return /^codex(?:\.exe|-(?:x86_64|aarch64)-(?:apple-darwin|unknown-linux-(?:gnu|musl)))?$/i.test(path.basename(image))||
    process.platform==='win32'&&isRenamedWindowsHostImage(image,'codex');
}
