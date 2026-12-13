import {createHash} from 'node:crypto';
import type {ImageReceiverEvidence} from '../../media/read-grant.js';
import type {Store} from '../../storage/store.js';
import type {Endpoint} from '../../types.js';
import {provedManagedSessionLaunch, type ManagedRuntime} from '../../hosts/managed-runtimes.js';
import {nativeVisionProbe} from '../../hosts/vision-probe.js';
import {imageProviderScope, type CodexImageState} from './image-evidence.js';

export type VisionProbe = (signal: AbortSignal) => Promise<boolean>;
export type Receiver = ImageReceiverEvidence & {probe?: VisionProbe};

type Config = {model_provider?:string; model_providers?:Record<string,Record<string,unknown>>; mcpNames?:string[]};

function responsesUrl(config: Config, id: string): string | undefined {
  const provider = config?.model_providers?.[id];
  if (config?.model_provider === id && provider?.wire_api === 'responses' && !provider.extended &&
    typeof provider.base_url === 'string') return provider.base_url;
}

export function probeReceiver(home: string, evidence: ImageReceiverEvidence | undefined, endpoint: Endpoint,
  codex?: {state: CodexImageState; native?: ManagedRuntime}, env = process.env, claudeBinary?: string): Receiver | undefined {
  if (!evidence || evidence.provider.kind !== 'custom' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(evidence.model)) return evidence;
  const host = codex ? 'codex' : 'claude';
  const provider = codex?.state.providerId ?? 'anthropic';
  const baseUrl = !codex ? env.ANTHROPIC_BASE_URL : provider === 'openai' ? env.OPENAI_BASE_URL :
    responsesUrl(codex.state.config as Config,provider);
  if (!baseUrl || imageProviderScope(host,provider,baseUrl) !== evidence.provider.scope) return evidence;
  let managed;
  const url = new URL(baseUrl);
  if (url.protocol !== 'https:' && !['localhost','127.0.0.1','[::1]'].includes(url.hostname)) return evidence;
  if (codex) {
    const {native, state} = codex;
    const read = state.probeConfig;
    if (!read || !native || native.state !== 'ready' || !native.configHome || !/^[A-Za-z0-9_-]+$/.test(provider) ||
        native.id !== endpoint.runtimeId || native.endpoint !== endpoint.address ||
        !provedManagedSessionLaunch(endpoint.peerId,evidence.nativeSessionId,native)) return evidence;

    if (provider !== 'openai') managed = {configHome:native.configHome, provider, servers:async (cwd:string) => {
      const config = await read(cwd) as Config;
      if (responsesUrl(config,provider) !== baseUrl) return;
      const servers = config.mcpNames;
      if (servers?.every(name => /^[A-Za-z0-9_-]+$/.test(name))) return servers;
    }};
  } else if (endpoint.mode !== 'claude-inbox' || !endpoint.imageReceiver?.base_path ||
      endpoint.imageReceiver.provider_mode !== 'anthropic') return evidence;
  const {pid,procStart} = codex?.native ?? endpoint;
  if (!pid || !procStart) return evidence;
  const target = {host, managed, executable:codex?.native?.executable ?? claudeBinary, pid, procStart, baseUrl, model:evidence.model} as const;
  return {...evidence, probe:signal => nativeVisionProbe(home,target,signal)};
}

const probeKey = (provider: string, model: string) =>
  'roomVisionProbe:' + createHash('sha256').update(JSON.stringify([provider, model])).digest('hex');


export class ImageProbes {
  private readonly controller = new AbortController();
  private paused = false;

  constructor(private readonly store: Store) {}

  supported(receiver: Receiver, start: boolean): boolean {
    if (!receiver.probe || receiver.provider.kind !== 'custom' || !receiver.rendererReady ||
      !receiver.provider.scope || !receiver.model || receiver.vision === 'unsupported') return false;
    const key = probeKey(receiver.provider.scope, receiver.model);
    const state = this.store.setting<string>(key);
    if (state !== undefined) return state === 'supported';
    const {signal} = this.controller, probe = receiver.probe;
    if (start && !this.paused && !signal.aborted) this.store.transaction(() => {
      if (this.store.setting(key) !== undefined) return;
      this.store.setSetting(key, 'attempted');
      this.store.afterCommit('room_vision_probe', () => {
        void Promise.resolve().then(() => !signal.aborted && probe(signal)).then(ok => {
          if (!ok || signal.aborted) return;
          this.store.transaction(() => {
            if (this.store.setting(key) === 'attempted') this.store.setSetting(key, 'supported');
          });
        }).catch(() => {                              });
      });
    });
    return false;
  }

  reject(provider: string, model: string): void {
    const key = probeKey(provider, model);
    if (this.store.setting(key) !== undefined) this.store.setSetting(key, 'rejected');
  }

  drain(paused: boolean): void { this.paused = paused; }
  stop(): void { this.controller.abort(); }
}
