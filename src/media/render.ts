import type {ImageAsset} from '../shared/room-model.js';
import {BridgeError} from '../shared/errors.js';
import {IMAGE_COPY, imagePreviewLabel} from '../integration/room-copy.js';
import {
  IMAGE_LIMITS, IMAGE_MCP_HINT_BYTES, IMAGE_ROUTE_LIMITS, IMAGE_CODEX_MCP_LIMIT, IMAGE_LEGACY_MCP_LIMIT,
  inlineImageMime, type ImageRenderInput, type ImageRenderResult, type ImageSnapshotAccess,
  type ImageWireBlock, type ImageWireFormat, type InlineImage,
} from './contracts.js';

const wireText = (format: ImageWireFormat, text: string): ImageWireBlock => ({type: format === 'codex-function' ? 'input_text' : 'text', text});
const writer = {
  'mcp': (image: InlineImage) => ({type: 'image', mimeType: image.mimeType, data: image.data}) as const,
  'agy-acp': (image: InlineImage) => ({type: 'image', mimeType: image.mimeType, data: image.data}) as const,
  'claude-mod': (image: InlineImage) => ({type: 'image', source: {type: 'base64', media_type: image.mimeType, data: image.data}}) as const,
  'codex-function': (image: InlineImage) => ({type: 'input_image', image_url: 'data:' + image.mimeType + ';base64,' + image.data}) as const,
} satisfies Record<ImageWireFormat, (image: InlineImage) => ImageWireBlock>;

const availability = ({label, id}: ImageAsset) => label + ' (' + id + ')';
const base64Length = (n: number) => 4 * Math.ceil(n / 3);
function routeHost({format,receiver}: ImageRenderInput) {
  return format === 'mcp' ? receiver ?? 'codex' : format === 'agy-acp' ? 'agy' :
    format === 'claude-mod' ? 'claude' : 'codex';
}

export const canInlineImage = (asset: ImageAsset) =>
  inlineImageMime(asset.mimeType) && asset.byteLength <= IMAGE_LIMITS.inlineBytes;


function envelopeBytes(input: ImageRenderInput, blocks: readonly ImageWireBlock[]): number {
  if (input.format === 'mcp' && !input.envelope) {
    const response = {jsonrpc:'2.0',id:Number.MAX_SAFE_INTEGER,result:{content:blocks}};
    return Buffer.byteLength(JSON.stringify(response)) + IMAGE_MCP_HINT_BYTES + 1;
  }
  const envelope = input.envelope?.(blocks) ?? (input.format === 'claude-mod' ? {result: blocks} : blocks);
  return Buffer.byteLength(JSON.stringify(envelope, null, input.format === 'claude-mod' ? 2 : undefined));
}


export async function renderImages(input: ImageRenderInput, snapshots: Pick<ImageSnapshotAccess, 'read' | 'file' | 'preview'>): Promise<ImageRenderResult> {
  const {assets, format, grant, text} = input;
  if (Buffer.byteLength(text) > IMAGE_LIMITS.textBytes) throw new BridgeError('image_text_limit', '这批信件正文超过图片渲染的文本上限。');
  const payload = [wireText(format, text)];
  const host = routeHost(input);
  const limit = format === 'mcp' && host === 'codex'
    ? input.receiver === 'codex' && input.codexImageHook ? IMAGE_CODEX_MCP_LIMIT : IMAGE_LEGACY_MCP_LIMIT
    : IMAGE_ROUTE_LIMITS[host];
  const tooWide = (asset: ImageAsset) => host === 'claude' && Math.max(asset.width,asset.height) > 8000;
  const previewDeadline = input.previewDeadline ?? performance.now() + IMAGE_LIMITS.previewMs;
  let previewSourceBytes = 0;
  const omitted = new Map(assets.map(asset => [asset.id, asset]));
  const candidates = [...omitted.values()];
  const selected: {index: number; image: InlineImage}[] = [];
  let raw = 0, encoded = 0;
  const descriptions = new Map<string,string>();
  const addRemainder = (blocks: ImageWireBlock[], remaining: Iterable<ImageAsset>) => {
    const references = Array.from(remaining, asset => {
      const cached = descriptions.get(asset.id);
      if (cached) return cached;
      const formatAllowed = inlineImageMime(asset.mimeType);

      const large = grant.mode === 'pixels' && formatAllowed &&
        (asset.byteLength > limit.raw_bytes || base64Length(asset.byteLength) >= limit.payload_bytes || tooWide(asset));
      const description = availability(asset) + (large ? ' — ' + snapshots.file(asset) : !formatAllowed ? ' — ' + asset.mimeType : '');
      descriptions.set(asset.id, description);
      return description;
    });
    if (!references.length) return blocks;
    const reason = grant.mode === 'pixels' ? IMAGE_COPY.notInlined : IMAGE_COPY.notCleared;
    return [...blocks, wireText(format, reason + '\n' + references.join('\n'))];
  };
  if (grant.mode === 'pixels') for (const asset of candidates) {
    if (selected.length === IMAGE_LIMITS.count || input.signal?.aborted) break;
    if (!inlineImageMime(asset.mimeType) || raw + asset.byteLength > IMAGE_LIMITS.inlineBytes) continue;
    let image: InlineImage = {ref: asset.id, label: asset.label, mimeType: asset.mimeType, data: ''};
    let label = wireText(format, availability(asset));

    const available = (title: ImageWireBlock, candidate: InlineImage, alone = false) => {
      const remaining = (alone ? candidates : [...omitted.values()]).filter(other => other.id !== asset.id);
      const before = alone ? payload.slice(0,1) : payload;
      const blocks = addRemainder([...before, title, writer[format](candidate)], remaining);
      return 3 * Math.floor((limit.payload_bytes - (alone ? 0 : encoded) - envelopeBytes(input, blocks)) / 4);
    };
    const withinLimit = !tooWide(asset) && asset.byteLength <= limit.raw_bytes;
    const original = withinLimit && asset.byteLength <= available(label,image);
    let file: string | undefined, maxBytes = 0;
    if (!original) {
      if (!snapshots.preview || previewSourceBytes + asset.byteLength > IMAGE_LIMITS.inlineBytes || performance.now() >= previewDeadline) continue;

      if (withinLimit && selected.length && asset.byteLength <= available(label,image,true)) continue;
      file = snapshots.file(asset);

      const previewTitle = wireText(format,imagePreviewLabel(asset,{width:9999,height:9999},file));
      maxBytes = Math.min(asset.byteLength,available(previewTitle,{...image,mimeType:'image/jpeg'}));
      if (maxBytes <= 0) continue;
      previewSourceBytes += asset.byteLength;
    }
    let bytes: Buffer;
    try { bytes = await snapshots.read(asset,input.signal); }
    catch (error) {
      if (!(error instanceof BridgeError) || error.code !== 'image_ref_unavailable') throw error;
      continue;
    }
    if (bytes.byteLength !== asset.byteLength) continue;
    if (!original) {
      const preview = await snapshots.preview!(bytes,{host,maxBytes},previewDeadline);
      if (!preview || preview.bytes.byteLength > maxBytes) continue;
      label = wireText(format,imagePreviewLabel(asset,preview,file!));
      image = {...image,mimeType:preview.mimeType};
      bytes = Buffer.from(preview.bytes.buffer,preview.bytes.byteOffset,preview.bytes.byteLength);
    }
    payload.push(label, writer[format](image));
    selected.push({index: payload.length - 1, image: {...image, data: bytes.toString('base64')}});
    raw += asset.byteLength;
    encoded += base64Length(bytes.byteLength);
    omitted.delete(asset.id);
  }
  let wire = addRemainder(payload, omitted.values());
  if (envelopeBytes(input, wire) + encoded > limit.payload_bytes)
    throw new BridgeError('image_render_limit', '这批信件及其图片引用超过渲染上限。');

  const extra = input.textWithExtras;
  let extrasOmitted: ImageRenderResult['extrasOmitted'];
  if (extra !== undefined && extra !== text) {
    if (Buffer.byteLength(extra) > IMAGE_LIMITS.textBytes) extrasOmitted = 'text_budget';
    else {
      const candidate = wire.slice();
      candidate[0] = wireText(format, extra);
      if (envelopeBytes(input, candidate) + encoded <= limit.payload_bytes) wire = candidate;
      else extrasOmitted = 'image_budget';
    }
  }
  for (const {index, image} of selected) wire[index] = writer[format](image);
  return {wire, renderedRefs: selected.map(item => item.image.ref), remainingRefs: [...omitted.keys()], ...(extrasOmitted ? {extrasOmitted} : {})};
}
