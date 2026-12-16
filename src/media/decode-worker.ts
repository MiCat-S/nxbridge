import {parentPort, workerData} from 'node:worker_threads';
import {decodeJpeg} from '@jimp/jpeg-js';
import {decode as decodePng} from '@jimp/pngjs';
import {BridgeError} from '../shared/errors.js';
import {IMAGE_LIMITS, type PreviewOptions} from './contracts.js';
import {imageFormat} from './image-format.js';
import {encodePreview} from './image-preview.js';

function run(input: Uint8Array, preview?: PreviewOptions) {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const metadata = imageFormat(bytes);
  let image: {width:number;height:number;data:Uint8Array;exif?:Uint8Array;exifBuffer?:Uint8Array};
  switch (metadata.mimeType) {
    case 'image/png':
      image = decodePng(bytes,{checkCRC:false});
      break;
    case 'image/jpeg':
      image = decodeJpeg(bytes,{tolerantDecoding:false,allowTruncated:false,maxResolutionInMP:IMAGE_LIMITS.pixels/1_000_000,maxMemoryUsageInMB:128});
      break;
    default:
      throw new BridgeError('image_format_unsupported','当前只对 PNG 和 JPEG 执行像素解码。');
  }
  if (image.width !== metadata.width || image.height !== metadata.height
    || image.data.length !== metadata.width * metadata.height * 4) {
    throw new BridgeError('image_invalid', '图片解码后的像素尺寸与原始图片不一致。');
  }
  return {image:metadata,preview:preview && encodePreview(image,preview)};
}

try {
  const result = workerData instanceof Uint8Array ? run(workerData) : run(workerData.bytes, workerData.preview);
  parentPort!.postMessage(result);
} catch (error) {
  parentPort!.postMessage({error: error instanceof BridgeError ? {code: error.code, message: error.message}
    : {code: 'image_invalid', message: '完整解码未能读取这张图片。'}});
}
