import {encodeJpeg} from '@jimp/jpeg-js';
import {encode as encodePng, type ImageData} from '@jimp/pngjs';
import type {ImagePreview, PreviewOptions} from './contracts.js';

type Decoded = ImageData & {exif?: Uint8Array; exifBuffer?: Uint8Array};


function orientation(image: Decoded): number | undefined {

  const bytes = image.exif ?? image.exifBuffer?.subarray(1);
  if (!bytes) return 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mark = view.getUint16(0), little = mark === 0x4949;
  if ((!little && mark !== 0x4d4d) || view.getUint16(2,little) !== 42) return;
  const offset = view.getUint32(4,little), count = view.getUint16(offset,little);
  for (let i = 0; i < count; i++) {
    const entry = offset + 2 + i * 12;
    if (view.getUint16(entry,little) !== 0x112) continue;
    if (view.getUint16(entry+2,little) !== 3 || view.getUint32(entry+4,little) !== 1) return;
    const direction = view.getUint16(entry+8,little);
    return direction >= 1 && direction <= 8 ? direction : undefined;
  }
  return 1;
}


function resize(image: ImageData, scale: number, direction: number): ImageData {
  const {width, height, data} = image;
  if (scale >= 1 && direction === 1) return image;
  const w = Math.max(1, Math.floor(width * scale)), h = Math.max(1, Math.floor(height * scale));
  const out = new Uint8Array(w * h * 4);
  const transpose = direction >= 5, stride = transpose ? h : w;
  const flipX = [2,3,7,8].includes(direction), flipY = [3,4,6,7].includes(direction);
  for (let y = 0; y < h; y++) {
    const top = y * height / h, bottom = (y + 1) * height / h;
    for (let x = 0; x < w; x++) {
      const left = x * width / w, right = (x + 1) * width / w;
      let r = 0, g = 0, b = 0, a = 0;
      for (let row = Math.floor(top); row < bottom; row++) {
        const dy = Math.min(row + 1, bottom) - Math.max(row, top);
        for (let col = Math.floor(left); col < right; col++) {
          const pos = (row * width + col) * 4;
          const weight = dy * (Math.min(col + 1, right) - Math.max(col, left)) * data[pos + 3]!;
          a += weight;
          r += data[pos]! * weight;
          g += data[pos + 1]! * weight;
          b += data[pos + 2]! * weight;
        }
      }
      if (!a) continue;
      const u = flipX ? w - 1 - x : x, v = flipY ? h - 1 - y : y;
      const dest = 4 * (transpose ? u * stride + v : v * stride + u);
      out[dest] = Math.round(r / a);
      out[dest + 1] = Math.round(g / a);
      out[dest + 2] = Math.round(b / a);
      out[dest + 3] = Math.round(a / ((right - left) * (bottom - top)));
    }
  }
  return {width:stride, height:transpose ? w : h, data:out};
}


export function encodePreview(image: Decoded, {host,maxBytes}: PreviewOptions): ImagePreview | undefined {
  const direction = orientation(image);
  if (!direction) return;
  const {width, height} = image;

  const maxEdge = host === 'claude' ? 1568 : 2048;
  const maxPixels = host === 'claude' ? 1_150_000 : 3_145_728;
  const scale = Math.min(1, maxEdge / Math.max(width,height), Math.sqrt(maxPixels / (width * height)));
  let current = resize(image,scale,direction);
  const output = (mimeType: ImagePreview['mimeType'], bytes: Uint8Array) =>
    ({mimeType, width:current.width, height:current.height, bytes});
  const png = () => encodePng(current,{deflateLevel:4,deflateStrategy:0});
  const jpeg = () => encodeJpeg(current,{quality:90,chromaSubsampling:'4:4:4',optimizeHuffman:false});
  let bytes: Uint8Array = png();
  if (bytes.byteLength <= maxBytes) return output('image/png',bytes);
  let opaque = true;
  for (let i = 3; i < current.data.length; i += 4) {
    if (current.data[i] !== 255) {opaque = false; break;}
  }
  if (opaque) {
    bytes = jpeg();
    if (bytes.byteLength <= maxBytes) return output('image/jpeg',bytes);
  }

  const smaller = Math.sqrt(maxBytes / bytes.byteLength) * 0.85;
  if (Math.max(current.width,current.height) * smaller < 256) return;
  current = resize(current,smaller,1);
  bytes = opaque ? jpeg() : png();
  if (bytes.byteLength <= maxBytes) return output(opaque ? 'image/jpeg' : 'image/png',bytes);
}
