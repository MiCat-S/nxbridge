import { readT3ThreadCompletion, type T3ThreadCompletion } from '../../hosts/t3-code.js';
import type { Store } from '../../storage/store.js';
import { pairMemberIds, type BridgeConfig, type Pair, type Peer } from '../../types.js';
import { memberEnabled } from '../member-control.js';

const CHECK_INTERVAL_MS = 30 * 60 * 1000;
export interface T3PairCompletion {
  peerId: string;
  threadId: string;
  state: T3ThreadCompletion;
}

interface Dependencies {
  paused: () => boolean;
  changing: (peerId: string) => boolean;
  busy: (peer: Peer) => boolean;
  change: (pair: Pair, work: () => Promise<void>) => Promise<void>;
  unpair: (pair: Pair, completion: T3PairCompletion) => void;
}

export class T3AutoUnpair {
  private nextCheck = 0;
  private checking?: Promise<void>;

  constructor(private store: Store, private config: BridgeConfig, private home: string, private deps: Dependencies,
    private read = readT3ThreadCompletion, private now = Date.now) {}

  private get enabled(): boolean { return this.config.t3AutoUnpair && !this.deps.paused(); }

  due(): boolean {
    if (!this.config.t3AutoUnpair) this.nextCheck = 0;
    return this.enabled && !this.checking && this.now() >= this.nextCheck;
  }

  sweep(): Promise<void> {
    if (this.checking) return this.checking;
    if (!this.due()) return Promise.resolve();
    this.nextCheck = this.now() + CHECK_INTERVAL_MS;
    const work = this.check().finally(() => { this.checking = undefined; });
    this.checking = work;
    return work;
  }

  private idle(pair: Pair, members: Peer[]): boolean {
    return members.every(peer => memberEnabled(this.store, peer) && !this.deps.busy(peer) &&
      !this.store.hasQueuedMessages(pair.id, peer.id) && !this.store.partnerRestartUnsettled(pair.id, peer.id) &&
      !this.store.expectedReplyFacts(pair.id, peer.id).length) &&
      !this.store.questions(true).some(question => question.pairId === pair.id);
  }

  private members(pair: Pair): Peer[] { return pairMemberIds(pair).map(id => this.store.peer(id)); }

  private async check(): Promise<void> {
    for (const pair of this.store.pairs()) {
      if (!this.enabled) return;
      await this.store.faults.run('t3_auto_unpair:' + pair.id, async () => {
        const members = this.members(pair);
        for (const peer of members) {
          const threadId = peer.t3ThreadId;
          if (peer.owner !== 'user' || !threadId) continue;
          if (!this.enabled || this.store.pairFor(peer.id)?.id !== pair.id || members.some(member => this.deps.changing(member.id))) return;
          if (!this.idle(pair, this.members(pair))) return;
          const bindingEpoch = this.store.bindings.current(peer.id)?.epoch;
          const state = await this.read(threadId, this.home);
          if (!state) continue;
          if (!this.enabled || members.some(member => this.deps.changing(member.id))) return;
          await this.deps.change(pair, async () => {
            const current = this.store.pairFor(peer.id);
            if (!this.enabled || current?.id !== pair.id) return;
            const source = this.store.peer(peer.id);
            if (source.owner !== 'user' || source.sessionId !== peer.sessionId || source.t3ThreadId !== threadId ||
              this.store.bindings.current(peer.id)?.epoch !== bindingEpoch || !this.idle(current, this.members(current))) return;
            this.deps.unpair(current, {peerId: source.id, threadId, state});
          });
          return;
        }
      });
    }
  }
}
