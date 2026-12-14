import { randomUUID } from 'node:crypto';
import { readT3ThreadCompletion, type T3ThreadCompletion } from '../../hosts/t3-code.js';
import type { Store } from '../../storage/store.js';
import type { BridgeConfig, Peer } from '../../types.js';
import type { Room } from '../../shared/room-model.js';
import { pairChangeKey, type PairChange } from './pair-changes.js';
import type { RoomCoordinator } from '../rooms/coordinator.js';
import { memberEnabled } from '../member-control.js';

const CHECK_INTERVAL_MS = 30 * 60 * 1000;
export interface T3Completion {
  peerId: string;
  threadId: string;
  state: T3ThreadCompletion;
}

interface Dependencies {
  paused: () => boolean;
  changing: (peerId: string) => boolean;
  busy: (peer: Peer) => boolean;
  change: (room: Room, work: () => Promise<void>) => Promise<void>;
  complete: (room: Room, completion: T3Completion) => void;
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

  private idle(room: Room, members: Peer[], completingPeerId: string): boolean {
    if (members.some(peer => !memberEnabled(this.store, peer) || this.deps.busy(peer)) ||
      this.store.pendingQuestionsInRoom(room.id).some(question => question.status !== 'needs_user' ||
        // A held question resumes at the user's next turn; a needs_user result without routing is already final.
        !!question.userRouting && question.expiresAt > this.now())) return false;
    if (room.kind === 'room') return !room.paused && !members.some(peer => peer.state === 'paused' || peer.pauseReason === 'interrupted') &&
      !this.store.rooms.hasUnsettledDeliveries(room.id, completingPeerId) &&
      !members.some(peer => this.store.rooms.replyDuties({owingMemberId: peer.id}).length ||
        this.store.partnerRestartUnsettled(room.id, peer.id));
    return members.every(peer => !this.store.hasQueuedMessages(room.id, peer.id) &&
      !this.store.partnerRestartUnsettled(room.id, peer.id) && !this.store.expectedReplyFacts(room.id, peer.id).length);
  }

  private members(room: Room): Peer[] { return this.store.cooperationMembers(room.id).map(id => this.store.peer(id)); }

  private async check(): Promise<void> {
    for (const initial of this.store.rooms.list()) {
      if (!this.enabled) return;
      await this.store.faults.run('t3_auto_unpair:' + initial.id, async () => {
        const members = this.members(initial);
        for (const peer of members) {
          const threadId = peer.t3ThreadId;
          if (peer.owner !== 'user' || !threadId) continue;
          const room = this.store.rooms.room(initial.id);
          if (!room || room.archived) return;
          if (!this.enabled || this.store.cooperationFor(peer.id)?.id !== room.id || members.some(member => this.deps.changing(member.id))) return;
          if (!this.idle(room, this.members(room), peer.id)) continue;
          const bindingEpoch = this.store.bindings.current(peer.id)?.epoch;
          const membershipId = this.store.cooperationFor(peer.id)!.membershipId;
          const state = await this.read(threadId, this.home);
          if (!state) continue;
          if (!this.enabled || members.some(member => this.deps.changing(member.id))) return;
          await this.deps.change(room, async () => {
            const current = this.store.rooms.room(room.id), membership = this.store.cooperationFor(peer.id);
            if (!this.enabled || !current || current.archived || current.revision !== room.revision ||
              membership?.id !== room.id || membership.membershipId !== membershipId) return;
            const source = this.store.peer(peer.id);
            if (source.owner !== 'user' || source.sessionId !== peer.sessionId || source.t3ThreadId !== threadId ||
              this.store.bindings.current(peer.id)?.epoch !== bindingEpoch || !this.idle(current, this.members(current), peer.id)) return;
            this.deps.complete(current, {peerId: source.id, threadId, state});
          });
        }
      });
    }
  }
}

export function completeT3Room(store: Store, coordinator: RoomCoordinator, room: Room, completion: T3Completion,
  notify: (peerId: string, id: string, message: string) => void): string[] {
  const members = store.cooperationMembers(room.id);
  const otherUser = members.some(id => id !== completion.peerId && store.peer(id).owner === 'user');
  const change = {roomId: room.id, revision: room.revision};
  const next = coordinator.applyRoster(otherUser
    ? {...change, action: 'leave', peerId: completion.peerId} : {...change, action: 'archive'});
  const source = store.peer(completion.peerId);
  const action = next.archived ? 'archived the room' : 'removed that member from the room';
  const message = 'nxbridge room notice: ' + source.host + ' ' + JSON.stringify(source.name) +
    ' T3 Code thread was ' + completion.state + '. nxbridge ' + action +
    '. Tell the user briefly. Restore membership only on a new user request.';
  for (const id of members) {
    if (store.cooperationFor(id)?.id === room.id) { notify(id, randomUUID(), message); continue; }
    const peer = store.peer(id);
    if (peer.host === 'agy') continue;
    const binding = store.bindings.current(id);
    const notice: PairChange = {
      id: randomUUID(), pair_id: room.id, session_id: peer.sessionId,
      ...(binding ? {binding: {key: binding.key, epoch: binding.epoch}} : {}), at: Date.now(),
      state: 'pending', source: 'pair_changed', wake: false,
      cancelled_message_ids: [], uncertain_message_ids: [], message,
    };
    store.setSetting(pairChangeKey(id), notice);
  }
  store.event('room.t3_auto_unpaired', {roomId: room.id, action: otherUser ? 'leave' : 'archive', ...completion}, members);
  return members;
}
