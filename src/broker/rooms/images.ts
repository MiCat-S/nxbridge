import {isDeepStrictEqual} from 'node:util';
import {BridgeError} from '../../shared/errors.js';
import type {ImageAsset, RoomAttachment} from '../../shared/room-model.js';
import type {Store} from '../../storage/store.js';
import type {Actor, Endpoint, Peer} from '../../types.js';
import {readCodexPromptImages, type CodexPromptImageSource} from '../../hosts/codex/codex-prompt-images.js';
import {ImageCaptureInbox, type ImageCaptureInput} from '../../media/capture-inbox.js';
import {IMAGE_LIMITS, nativeImageAlias, type ImageRenderInput, type ImageRenderResult, type ImageSendScope, type ImageWireFormat} from '../../media/contracts.js';
import {imageReadGrant, parseImageScope, type UserImageOptIn} from '../../media/read-grant.js';
import {canInlineImage, renderImages} from '../../media/render.js';
import {imageAdmissionRejection,type ImageAdmissionRejection} from '../../shared/image-admission.js';
import {ImageSnapshots} from '../../media/snapshots.js';
import {imagePauseKey,imageRejections,imageInputRejected,type ImageReceiverPauses} from './image-pauses.js';
import {ImageProbes, type Receiver} from './image-probes.js';
import {currentMemberEndpoint} from './member-facts.js';
import type {RoomContext} from './coordinator.js';
export {roomImageSelection} from '../delivery/image-references.js';

export interface PreparedOwnImages {
  readonly scope: ImageSendScope;
  readonly turnId: string;
  readonly sourceRefs: ReadonlyMap<string, string>;
}

export interface PreparedRoomImages extends PreparedOwnImages {
  readonly membershipId: string;
}

export interface RoomImagePorts {
  receiverEvidence?(peer: Peer, endpoint: Endpoint | undefined, format: ImageWireFormat):
    Receiver | undefined | Promise<Receiver | undefined>;
  userOptIn?(providerScope: string, model: string): UserImageOptIn | undefined;
}

export interface RoomImageRender extends ImageRenderResult {scopeRevision?: string; imageCurrent?: () => boolean}

const unavailable = () => new BridgeError('image_ref_unavailable', '图片引用不可用或不属于当前提示和已授权的信件。');
const missingSource = () => new BridgeError('image_source_unavailable', '当前原生用户提示没有可核验的图片批次。');
const staleMembership = () => new BridgeError('room_membership_changed', '房间成员代次或窗口租约已改变，请查看最新状态。');
const countLimit = () => new BridgeError('image_count_limit', '一条信件中的图片数量超过上限。');
const exposureKey = (peer: Peer) => 'roomImageExposure:' + peer.id;
const logFamily='roomImageLog';
const logWindowMs=60_000;
const routeIdentity = (endpoint: Endpoint) => JSON.stringify([endpoint.epoch,endpoint.bindingEpoch,endpoint.runtimeId]);
const hookIdentity = (peer:Peer, endpoint:Endpoint) => JSON.stringify([peer.sessionId,endpoint.epoch,endpoint.bindingEpoch,
  endpoint.runtimeId,endpoint.mode,endpoint.address,endpoint.configHome,endpoint.mcpNamespace,
  endpoint.native?.pid,endpoint.native?.procStart,endpoint.pid,endpoint.procStart]);
type ImageExposure = {sessionId:string;route:string;turnId:string;scopes:string[];rejection?:ImageAdmissionRejection;logUntil?:number};


export class RoomImages {
  private readonly snapshots: ImageSnapshots;
  private readonly inbox: ImageCaptureInbox;
  private collecting?: Promise<number>;
  private readonly codexHooks = new WeakMap<object, Map<string,string>>();
  readonly probes: ImageProbes;

  constructor(home: string, private readonly store: Store, private readonly ports: RoomImagePorts = {}) {
    this.snapshots = new ImageSnapshots(home, store.media);
    this.probes = new ImageProbes(store);
    this.inbox = new ImageCaptureInbox(home, this.snapshots);
  }

  private requireCurrentPeer(peer: Peer) {
    const current = this.store.getPeer(peer.id);
    if (!current || current.enabled === false || !peer.sessionId || current.sessionId !== peer.sessionId) throw staleMembership();
  }

  private requireCurrent(context: RoomContext) {
    const {room, member, peer} = context;
    this.requireCurrentPeer(peer);
    const cooperation = this.store.cooperationFor(peer.id);
    if (cooperation?.id !== room.id || cooperation.membershipId !== member.id) throw staleMembership();
  }

  private sourceScope(peer: Peer, actor: Actor): ImageSendScope {
    const binding = this.store.bindings.current(peer.id);
    if (binding?.transitioning || (binding && actor.binding?.epoch !== binding.epoch)) throw staleMembership();
    return {peerId: peer.id, sessionId: actor.sessionId,
      epoch: binding?.epoch ?? this.store.endpoint(peer.id)?.epoch};
  }


  async captureClaude(peer: Peer, actor: Actor, input: ImageCaptureInput) {
    this.requireCurrentPeer(peer);
    if (peer.host !== 'claude' || !['root', 'fork'].includes(peer.kind) || actor.host !== peer.host || actor.via
      || actor.sessionId !== peer.sessionId || !actor.turnId) throw missingSource();
    const scope = this.sourceScope(peer, actor);
    if (!scope.epoch) throw missingSource();
    const result = await this.inbox.accept({originPeerId: scope.peerId, sourceSessionId: scope.sessionId,
      sourceEpoch: scope.epoch, sourceTurnId: actor.turnId}, input);
    this.requireCurrentPeer(peer);
    if (this.sourceScope(peer, actor).epoch !== scope.epoch) throw staleMembership();
    return result;
  }


  async prepareOwn(peer: Peer, actor: Actor, refs: readonly string[], codexSource?: CodexPromptImageSource): Promise<PreparedOwnImages | undefined> {
    if (new Set(refs).size > IMAGE_LIMITS.count) throw countLimit();
    const selected = [...new Set(refs.filter(ref => ref.startsWith('#')))];
    if (!selected.length) return;
    this.requireCurrentPeer(peer);
    if (peer.host !== 'codex' || !['root', 'fork'].includes(peer.kind) || actor.host !== peer.host || actor.via
      || !codexSource || !actor.turnId || actor.turnId !== codexSource.turnId || actor.sessionId !== peer.sessionId
      || codexSource.sessionId !== actor.sessionId) throw missingSource();
    const scope = this.sourceScope(peer, actor);
    if (!scope.epoch) throw missingSource();
    const origin = {originPeerId: scope.peerId, sourceSessionId: scope.sessionId, sourceEpoch: scope.epoch, sourceTurnId: codexSource.turnId};
    const requireCurrentSource = () => {
      this.requireCurrentPeer(peer);
      if (this.sourceScope(peer, actor).epoch !== scope.epoch) throw staleMembership();
    };
    const sourceRefs = new Map<string, string>();
    for (const sourceImageId of selected) {
      const cached = this.store.media.byOrigin({...origin, sourceImageId});
      if (cached) sourceRefs.set(sourceImageId, cached.id);
    }
    const missing = selected.filter(ref => !sourceRefs.has(ref));
    if (missing.length) {
      const images = await readCodexPromptImages(codexSource, new Set(missing));
      const byId = new Map(images.map(image => [image.sourceImageId, image]));
      const chosen = missing.map(ref => {
        const image = byId.get(ref);
        if (!image) throw unavailable();
        return image;
      });
      requireCurrentSource();
      for (const asset of await this.snapshots.capture({origin, variant: 'host_prepared', images: chosen})) {
        sourceRefs.set(asset.sourceImageId, asset.id);
      }
      requireCurrentSource();
    }
    return {scope, turnId: codexSource.turnId, sourceRefs};
  }

  async prepareSend(context: RoomContext, actor: Actor, refs: readonly string[], codexSource?: CodexPromptImageSource): Promise<PreparedRoomImages | undefined> {
    this.requireCurrent(context);
    const prepared = await this.prepareOwn(context.peer, actor, refs, codexSource);
    if (!prepared) return;
    this.requireCurrent(context);
    return {...prepared, membershipId: context.member.id};
  }

  ownDraftAttachments(peer:Peer,actor:Actor,refs:readonly string[],selectionId?:string):RoomAttachment[]{
    this.requireCurrentPeer(peer);
    const scope=this.sourceScope(peer,actor);
    if(actor.host!==peer.host||actor.via||actor.sessionId!==peer.sessionId||!actor.turnId||!scope.epoch)throw unavailable();
    const selectedRefs=refs.map(ref=>{
      const alias=nativeImageAlias(ref);
      const asset=alias?this.store.media.byOrigin({originPeerId:peer.id,sourceSessionId:actor.sessionId,sourceEpoch:scope.epoch,sourceTurnId:actor.turnId!,sourceImageId:alias}):this.store.media.get(ref);
      if(!asset||asset.sourceTurnId!==actor.turnId)throw unavailable();
      return asset.id;
    });
    return this.snapshots.resolveForSend({actor:scope,selectedRefs,
      retainedDraftRefs:selectionId?selectedRefs.filter(ref=>this.store.media.heldDraftAttachment(ref,selectionId)):undefined});
  }


  validateFormationDraft(peer: Peer, actor: Actor, refs: readonly string[]): void {
    this.requireCurrentPeer(peer);
    const room = this.store.cooperationFor(peer.id);
    this.resolveAttachments(peer, actor, refs, room?.membershipId ? {id:room.id,membershipId:room.membershipId} : undefined);
  }

  attachments(context: RoomContext, actor: Actor, refs: readonly string[], prepared?: PreparedOwnImages | PreparedRoomImages): RoomAttachment[] {
    this.requireCurrent(context);
    return this.resolveAttachments(context.peer, actor, refs, {id:context.room.id,membershipId:context.member.id}, prepared);
  }

  private resolveAttachments(peer: Peer, actor: Actor, refs: readonly string[], room?: {id:string;membershipId:string},
    prepared?: PreparedOwnImages | PreparedRoomImages): RoomAttachment[] {
    const scope = this.sourceScope(peer, actor);
    if (prepared && (('membershipId' in prepared && prepared.membershipId !== room?.membershipId) || prepared.scope.peerId !== scope.peerId
      || prepared.scope.sessionId !== scope.sessionId || prepared.scope.epoch !== scope.epoch
      || prepared.turnId !== actor.turnId)) throw staleMembership();

    if (actor.host !== peer.host || actor.via || actor.sessionId !== peer.sessionId) throw unavailable();
    const sourceTurnId = actor.turnId;
    const selectedRefs = [...new Set(refs.map(ref => {
      const alias = nativeImageAlias(ref);
      if (!alias) return prepared?.sourceRefs.get(ref) ?? ref;
      if (peer.host !== 'claude' || actor.host !== 'claude' || !sourceTurnId || !scope.epoch) throw unavailable();
      const origin = {originPeerId: scope.peerId, sourceSessionId: scope.sessionId, sourceEpoch: scope.epoch, sourceTurnId};
      const asset = this.store.media.byOrigin({...origin, sourceImageId: alias});
      if (asset) return asset.id;
      if (this.inbox.pending(origin, alias)) throw new BridgeError('ref_pending', '当前用户提示的图片仍在采集，信件尚未发送。');
      throw unavailable();
    }))];
    if (selectedRefs.length > IMAGE_LIMITS.count) throw countLimit();
    const authorizedForwardRefs = room && selectedRefs.filter(ref => this.store.rooms.visibleAttachment(room.id, room.membershipId, ref));
    return this.snapshots.resolveForSend({actor: scope, selectedRefs, authorizedForwardRefs});
  }

  assetsForMember(context: RoomContext, refs: readonly string[]): ImageAsset[] {
    this.requireCurrent(context);
    return [...new Set(refs)].map(ref => {
      if (!this.store.rooms.visibleAttachment(context.room.id, context.member.id, ref)) throw unavailable();
      const asset = this.store.media.get(ref);
      if (!asset) throw unavailable();
      return asset;
    });
  }

  private rejected(peer: Peer) {
    return imageRejections(peer,this.store.setting<ImageReceiverPauses>(imagePauseKey(peer)));
  }

  recordRejection(peer: Peer, scopeRevision: string, status: number | undefined, message: string): boolean {
    const rejection=imageAdmissionRejection(status,message);
    return !!rejection&&this.recordNativeRejection(peer,scopeRevision,rejection);
  }

  recordNativeRejection(peer: Peer, scopeRevision: string, {status}: ImageAdmissionRejection): boolean {
    const scope = parseImageScope(scopeRevision);
    if (!peer.sessionId || this.store.getPeer(peer.id)?.sessionId !== peer.sessionId || scope?.[0] !== peer.sessionId) return false;
    const rejected = this.rejected(peer);
    if (rejected.some(item => item.scopeRevision === scopeRevision)) return true;
    const item = {scopeRevision, rejectedAt: Date.now(), status};
    this.store.transaction(() => {
      this.probes.reject(scope[4], scope[3]);
      this.store.setSetting(imagePauseKey(peer), {sessionId: peer.sessionId, rejected: [...rejected, item]});
      this.store.event('room.image.paused', {peerId: peer.id, rejectedAt: item.rejectedAt, status}, [peer.id]);
    });
    return true;
  }


  exposed(peer: Peer, endpoint: Endpoint, turnId: string, scopes: readonly string[]): void {
    if(!scopes.length||!peer.sessionId||!this.currentReceiver(peer,endpoint))return;
    const route=routeIdentity(endpoint),existing=this.store.setting<ImageExposure[]>(exposureKey(peer))??[];

    const nativeScopes=scopes.filter(scope=>{
      const parsed=parseImageScope(scope);
      if(parsed?.[0]!==peer.sessionId)return false;
      try{const generation:unknown=JSON.parse(parsed[1]);return Array.isArray(generation)&&JSON.stringify(generation.slice(0,3))===route;}catch{return false;}
    });
    if(!nativeScopes.length)return;
    const matching=existing.filter(value=>value.sessionId===peer.sessionId);
    const found=matching.find(value=>value.route===route&&value.turnId===turnId);
    const combined=[...new Set([...(found?.scopes??[]),...nativeScopes])];
    if(found&&combined.length===found.scopes.length)return;
    this.store.setSetting(exposureKey(peer),[...matching.filter(value=>value!==found),
      {sessionId:peer.sessionId,route,turnId,scopes:combined,rejection:found?.rejection,logUntil:found?.logUntil}].slice(-16));
  }

  private exposure(peer:Peer,endpoint:Endpoint,turnId:string,records=this.store.setting<ImageExposure[]>(exposureKey(peer))){
    const route=routeIdentity(endpoint);
    return records?.find(value=>value.sessionId===peer.sessionId&&value.route===route&&value.turnId===turnId);
  }

  hasExposure(peer:Peer,endpoint:Endpoint,turnId:string):boolean{
    return !!this.exposure(peer,endpoint,turnId)?.scopes.length;
  }


  codexExposure(peer:Peer,endpoint:Endpoint,turnId:string,failedAt?:number):Readonly<Pick<ImageExposure,'rejection'|'logUntil'>>|undefined{
    const records=this.store.setting<ImageExposure[]>(exposureKey(peer));

    if(peer.host==='codex'){
      const settled=records?.find(value=>value.sessionId===peer.sessionId&&value.turnId===turnId&&value.rejection);
      if(settled)return settled;
    }
    const entry=records&&this.exposure(peer,endpoint,turnId,records);

    if(entry&&entry.logUntil===undefined&&failedAt!==undefined&&endpoint.configHome&&endpoint.pid&&this.currentReceiver(peer,endpoint)){
      entry.logUntil=Math.min(failedAt,Date.now())+logWindowMs;
      this.store.transaction(()=>{
        this.store.setSetting(exposureKey(peer),records);
        this.store.setSetting(logFamily+':'+peer.id,turnId);
      });
    }
    return entry;
  }


  *pendingCodexLogs(){
    for(const key of this.store.settingKeys(logFamily)){
      const peer=this.store.getPeer(key.slice(logFamily.length+1)),turnId=this.store.setting<string>(key);
      const endpoint=peer&&this.store.endpoint(peer.id);
      const entry=peer&&endpoint&&turnId?this.exposure(peer,endpoint,turnId):undefined;
      if(!peer||peer.host!=='codex'||!endpoint||!entry?.logUntil||entry.rejection||Date.now()>=entry.logUntil){
        this.store.deleteSetting(key);
        continue;
      }
      yield{peer,endpoint,turnId:entry.turnId,until:entry.logUntil};
    }
  }

  rejectExposed(peer: Peer, endpoint: Endpoint, turnId: string, rejection: ImageAdmissionRejection):boolean{
    if(!this.currentReceiver(peer,endpoint))return false;
    const records=this.store.setting<ImageExposure[]>(exposureKey(peer)),entry=this.exposure(peer,endpoint,turnId,records);
    if(!entry?.scopes.length)return false;
    if(peer.host==='codex'){
      if(entry.rejection)return true;

      const [scope,...rest]=entry.scopes,first=parseImageScope(scope!);
      if(!first||rest.some(value=>{
        const next=parseImageScope(value);
        return !next||next[3]!==first[3]||next[4]!==first[4];
      }))return false;
      return this.store.transaction(()=>{
        if(!this.recordNativeRejection(peer,scope!,rejection))return false;
        entry.rejection={status:rejection.status};
        this.store.setSetting(exposureKey(peer),records);
        return true;
      });
    }
    let recorded=false;
    for(const scope of entry.scopes)recorded=this.recordNativeRejection(peer,scope,rejection)||recorded;
    return recorded;
  }

  status(peer: Peer) {
    return {rejected_scopes: this.rejected(peer).map(({scopeRevision, rejectedAt, status}) => {
      const scope = parseImageScope(scopeRevision);
      return {rejected_at: rejectedAt, status, ...(scope ? {renderer:scope[2], model:scope[3]} : {})};
    })};
  }

  private currentReceiver(peer: Peer, endpoint: Endpoint):boolean{
    const current = this.store.getPeer(peer.id);
    return !!current&&current.sessionId===peer.sessionId&&current.enabled!==false&&this.store.endpoints(peer.id).some(item=>item.active
      && item.epoch===endpoint.epoch&&item.address===endpoint.address&&item.bindingEpoch===endpoint.bindingEpoch&&item.runtimeId===endpoint.runtimeId);
  }


  private renderEndpoint(peer: Peer, endpoint: Endpoint):Endpoint | undefined{
    const current = this.store.getPeer(peer.id);
    if (!current || current.sessionId !== peer.sessionId || current.enabled === false || current.model !== peer.model) return;
    const active = currentMemberEndpoint(this.store,current);
    if (active && active.epoch === endpoint.epoch && active.mode === endpoint.mode &&
        active.address === endpoint.address && active.bindingEpoch === endpoint.bindingEpoch && active.runtimeId === endpoint.runtimeId &&
        active.pid === endpoint.pid && active.procStart === endpoint.procStart && active.modRevision === endpoint.modRevision &&
        active.native?.pid === endpoint.native?.pid && active.native?.procStart === endpoint.native?.procStart &&
        active.configHome === endpoint.configHome && active.modelObservation?.sessionId === endpoint.modelObservation?.sessionId &&
        active.modelObservation?.model === endpoint.modelObservation?.model && isDeepStrictEqual(active.imageReceiver, endpoint.imageReceiver))
      return active;
  }

  private async receiver(peer: Peer, endpoint: Endpoint, format: ImageWireFormat): Promise<Receiver | undefined> {
    let evidence: Receiver | undefined;
    try { evidence = await this.ports.receiverEvidence?.(peer, endpoint, format); }
    catch (error) {

      if (error instanceof BridgeError && !['timeout','disconnected','rpc_backpressure','response_too_large',
        'native_work_unverified','runtime_record_invalid','runtime_ambiguous','-32601','-32602','-32603'].includes(error.code)) throw error;
      return;
    }
    return evidence?.nativeSessionId === peer.sessionId && evidence.renderer === format ? evidence : undefined;
  }


  private grant(peer: Peer, evidence: Receiver | undefined, startProbe = false) {
    if (!evidence) return imageReadGrant(undefined);
    const {provider, model} = evidence;
    const blocked = imageInputRejected(this.rejected(peer), evidence, peer.host);
    const userOptIn = this.ports.userOptIn?.(provider.scope, model);
    const grant = imageReadGrant(evidence, {userOptIn, blocked: () => blocked});
    if (blocked || grant.mode === 'pixels' || !this.probes.supported(evidence, startProbe)) return grant;
    return imageReadGrant(evidence, {verifiedVision: {providerScope: provider.scope, model}});
  }


  observeCodexHook(connection: object, peer: Peer, endpoint: Endpoint): void {
    let scopes = this.codexHooks.get(connection);
    if (!scopes) this.codexHooks.set(connection,scopes = new Map());
    scopes.set(peer.id,hookIdentity(peer,endpoint));
    if (scopes.size > 64) scopes.delete(scopes.keys().next().value!);
  }

  async render(peer: Peer, endpoint: Endpoint | undefined, format: ImageWireFormat,
    content: string | Pick<ImageRenderInput, 'text' | 'textWithExtras'>, assets: readonly ImageAsset[],
    envelope?: ImageRenderInput['envelope'], connection?: object): Promise<RoomImageRender> {
    const verifiedHook = (active: Endpoint | undefined) => !!connection && !!active &&
      this.codexHooks.get(connection)?.get(peer.id) === hookIdentity(peer,active);
    const codexImageHook = format === 'mcp' && peer.host === 'codex' && verifiedHook(endpoint);
    const {text, textWithExtras} = typeof content === 'string' ? {text: content} : content;
    const input = {format, receiver: peer.host, codexImageHook, text, textWithExtras, assets, envelope, previewDeadline: performance.now()+IMAGE_LIMITS.previewMs};
    const references = () => renderImages({...input, grant: imageReadGrant(undefined)}, this.snapshots);
    if (!assets.length || !peer.sessionId || !endpoint?.active || endpoint.peerId !== peer.id ||
        Buffer.byteLength(text) > IMAGE_LIMITS.textBytes) return references();
    const membership = this.store.cooperationFor(peer.id);

    const current = () => this.store.membershipMatches(peer.id, membership) ? this.renderEndpoint(peer, endpoint) : undefined;
    const first = this.renderEndpoint(peer,endpoint);
    if (!first) return references();

    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>(resolve => {
      timer = setTimeout(() => {resolve(undefined); controller.abort();}, IMAGE_LIMITS.renderMs);
    });
    try {
      const evidence = await Promise.race([this.receiver(peer, first, format), timeout]);
      if (!evidence || !current()) return references();
      const grant = this.grant(peer, evidence, assets.some(canInlineImage));
      if (grant.mode === 'reference') return references();
      const result = await Promise.race([renderImages({...input, grant, signal:controller.signal}, this.snapshots), timeout]);
      if (!result) return references();
      const live = current();
      if (!live) return references();
      const observed = await Promise.race([this.receiver(peer, live, format), timeout]);
      if (!observed) return references();
      const imageCurrent = () => {
        const active = current();
        if (!active || codexImageHook && !verifiedHook(active)) return false;
        const checked = this.grant(peer, observed);
        return checked.mode === 'pixels' && checked.scopeRevision === grant.scopeRevision;
      };
      if (!imageCurrent()) return references();
      return {...result, imageCurrent, ...(result.renderedRefs.length ? {scopeRevision: grant.scopeRevision} : {})};
    } finally {clearTimeout(timer);}
  }

  collectExpired(now = Date.now()): Promise<number> {
    return this.collecting ??= (async () => {
      await this.inbox.collectExpired(now);
      return this.snapshots.collectExpired(now);
    })().finally(() => {this.collecting = undefined;});
  }
}
