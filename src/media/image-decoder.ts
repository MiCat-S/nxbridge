import {Worker} from 'node:worker_threads';
import {BridgeError} from '../shared/errors.js';
import {IMAGE_LIMITS, inlineImageMime, type ImagePreview, type PreviewOptions} from './contracts.js';
import {capturedImageMime, imageFormat, type ImageDimensions} from './image-format.js';

declare const __NXBRIDGE_BUNDLED__: boolean;
const bundled = typeof __NXBRIDGE_BUNDLED__ === 'boolean' && __NXBRIDGE_BUNDLED__;
const workerPath = new URL(bundled ? './media-decode-worker.mjs' : './decode-worker.js', import.meta.url);


export async function inspectCapturedImage(bytes: Uint8Array): Promise<ImageDimensions> {
  if (bytes.byteLength > IMAGE_LIMITS.originalBytes) throw new BridgeError('image_size', '图片原始字节超过采集上限。');
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mimeType = capturedImageMime(buffer);
  if (!inlineImageMime(mimeType)) return imageFormat(buffer,mimeType);
  return (await decode(bytes, 10000)).image;
}

let previewRunning = false;

export async function imagePreview(bytes: Buffer, options: PreviewOptions, deadline: number): Promise<ImagePreview | undefined> {
  const timeout = Math.floor(deadline - performance.now());
  if (previewRunning || timeout <= 0 || bytes.byteLength > IMAGE_LIMITS.inlineBytes) return;
  previewRunning = true;
  try { return (await decode(bytes, timeout, options)).preview; }
  catch { return; }
  finally { previewRunning = false; }
}

interface Decoded {image: ImageDimensions; preview?: ImagePreview}
async function decode(bytes: Uint8Array, timeout: number, preview?: PreviewOptions): Promise<Decoded> {

  const owned = Uint8Array.from(bytes);
  const worker = new Worker(workerPath, {
    workerData: preview ? {bytes:owned,preview} : owned, transferList: [owned.buffer], resourceLimits: {maxOldGenerationSizeMb: 64},
    stdout: true, stderr: true,
  });
  worker.stdout?.resume();
  worker.stderr?.resume();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<Decoded>((resolve, reject) => {
      const failed = () => reject(new BridgeError('image_decoder_failed', '图片解码进程未能完成校验。'));
      timer = setTimeout(() => reject(new BridgeError('image_decode_timeout', '图片解码超过时间上限。')), timeout);
      worker.once('error', failed);
      worker.once('exit', failed);
      worker.once('message', result => {
        if (result?.image) resolve(result as Decoded);
        else if (result?.error) reject(new BridgeError(result.error.code, result.error.message));
        else failed();
      });
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
