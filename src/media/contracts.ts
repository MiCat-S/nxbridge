import type {ImageAsset, ImageOrigin, RoomAttachment} from '../shared/room-model.js';
import type {Host} from '../shared/host-metadata.js';

export const IMAGE_LIMITS = {
  count: 8,
  originalBytes: 32 * 1024 * 1024,
  aggregateBytes: 32 * 1024 * 1024,

  inlineBytes: 16 * 1024 * 1024,

  previewMs: 6000,
  renderMs: 12000,
  textBytes: 256 * 1024,
  pixels: 16_000_000,
  dimension: 16_384,
} as const;

function routeLimit(wireBytes: number, reserve: number) {
  const payload = wireBytes - reserve;
  return {
    wire_bytes: wireBytes, payload_bytes: payload,

    raw_bytes: Math.min(IMAGE_LIMITS.inlineBytes, 3 * Math.floor(payload / 4)),
  };
}

export const IMAGE_ROUTE_LIMITS = {

  codex: routeLimit(8 * 1024 * 1024, 0),

  claude: routeLimit(4 * 1024 * 1024, 1),

  agy: routeLimit(32 * 1024 * 1024, 6 * IMAGE_LIMITS.textBytes + 64),
} as const;


export const IMAGE_CODEX_MCP_LIMIT = routeLimit(IMAGE_ROUTE_LIMITS.codex.wire_bytes, 256 * 1024);
export const IMAGE_LEGACY_MCP_LIMIT = routeLimit(2 * 1024 * 1024, 256 * 1024);


export const IMAGE_MCP_HINT_BYTES = 16 * 1024;

export interface PreviewOptions {
  host: Host;
  maxBytes: number;
}

export interface ImagePreview {
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  bytes: Uint8Array;
}

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
export const inlineImageMime = (mime: string): mime is 'image/png' | 'image/jpeg' => mime === 'image/png' || mime === 'image/jpeg';
export const nativeImageAlias = (value: string): string | undefined => /^[0-9a-f]{8}$/i.test(value) ? value.toLowerCase() : undefined;

export interface CapturedPromptImage {
  sourceImageId: string;
  label: string;
  mediaType: string;
  data: Uint8Array;
}


export interface TrustedPromptBatch {
  origin: Omit<ImageOrigin, 'sourceImageId'>;
  variant: ImageAsset['variant'];
  images: readonly CapturedPromptImage[];
}

export interface ImageCatalog {
  get(id: string): ImageAsset | undefined;
  byOrigin(origin: ImageOrigin): ImageAsset | undefined;
  add(asset: ImageAsset): ImageAsset;
  unreferencedExpired(now?: number, limit?: number): ImageAsset[];
  deleteUnreferenced(id: string, now?: number): boolean;
}

export interface ImageSendScope {
  peerId: string;
  sessionId: string;
  epoch?: string;
}

export interface ImageSendSelection {
  actor: ImageSendScope;
  selectedRefs: readonly string[];

  authorizedForwardRefs?: readonly string[];
  retainedDraftRefs?: readonly string[];
}

export interface ImageSnapshotAccess {
  byOrigin(origin: ImageOrigin): ImageAsset | undefined;
  capture(batch: TrustedPromptBatch): Promise<ImageAsset[]>;
  resolveForSend(selection: ImageSendSelection): RoomAttachment[];
  read(asset: ImageAsset, signal?: AbortSignal): Promise<Buffer>;
  preview?(image: Buffer, options: PreviewOptions, deadline: number): Promise<ImagePreview | undefined>;
  file(asset: ImageAsset): string;
  collectExpired(now?: number): Promise<number>;
}

export type ImageReadGrant =
  | {mode: 'pixels'; scopeRevision: string}
  | {mode: 'reference'; reason: 'unknown_model' | 'unknown_provider' | 'unsupported_transport' | 'blocked_scope'};

export type ImageWireFormat = 'mcp' | 'claude-mod' | 'codex-function' | 'agy-acp';

export interface InlineImage {
  ref: string;
  label: string;
  mimeType: ImageMime;
  data: string;
}

export type ImageWireBlock =
  | {type: 'text'; text: string}
  | {type: 'image'; mimeType: ImageMime; data: string}
  | {type: 'image'; source: {type: 'base64'; media_type: ImageMime; data: string}}
  | {type: 'input_text'; text: string}
  | {type: 'input_image'; image_url: string};

export interface ImageRenderInput {
  format: ImageWireFormat;

  receiver?: Host;

  codexImageHook?: boolean;
  text: string;

  textWithExtras?: string;

  assets: readonly ImageAsset[];
  grant: ImageReadGrant;
  previewDeadline?: number;
  signal?: AbortSignal;

  envelope?: (blocks: readonly ImageWireBlock[]) => unknown;
}

export interface ImageRenderResult {
  wire: ImageWireBlock[];
  renderedRefs: string[];
  remainingRefs: string[];

  extrasOmitted?: 'text_budget' | 'image_budget';
}
