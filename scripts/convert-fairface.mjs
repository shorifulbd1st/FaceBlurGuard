// Converts the FairFace model (ONNX, 85 MB) to the small format that
// extension/fairface.js reads. Weights are stored as 8-bit numbers.
//
// 1. Download https://github.com/yakhyo/fairface-onnx/releases/download/weights/fairface.onnx
// 2. Run: node scripts/convert-fairface.mjs path/to/fairface.onnx
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension/models');
if (!process.argv[2]) throw new Error('Usage: node scripts/convert-fairface.mjs fairface.onnx');

// ---- Minimal reader for the ONNX file format (protocol buffers) ----
function readFields(buffer) {
  const fields = {};
  let at = 0;
  const varint = () => {
    let value = 0;
    let factor = 1;
    for (;;) {
      const byte = buffer[at++];
      value += (byte & 127) * factor;
      if (byte < 128) return value;
      factor *= 128;
    }
  };
  while (at < buffer.length) {
    const tag = varint();
    let value;
    if ((tag & 7) === 0) value = varint();
    else if ((tag & 7) === 1) value = buffer.subarray(at, (at += 8));
    else if ((tag & 7) === 2) {
      const length = varint();
      value = buffer.subarray(at, (at += length));
    } else if ((tag & 7) === 5) value = buffer.subarray(at, (at += 4));
    else throw new Error('unexpected file format');
    (fields[tag >>> 3] ??= []).push(value);
  }
  return fields;
}
const list = (values = []) => values.flatMap((v) => (typeof v === 'number' ? [v] : [...v])); // small numbers only
function readDims(values = []) {
  // Dimensions such as 512 need more than one byte when packed.
  return values.flatMap((v) => {
    if (typeof v === 'number') return [v];
    const out = [];
    for (let i = 0; i < v.length; ) {
      let n = 0;
      let f = 1;
      do {
        n += (v[i] & 127) * f;
        f *= 128;
      } while (v[i++] > 127);
      out.push(n);
    }
    return out;
  });
}

const graph = readFields(readFields(readFileSync(process.argv[2]))[7][0]);
const tensors = new Map(
  graph[5].map(readFields).map((t) => {
    const raw = Buffer.from(t[9][0]); // copy, so it is aligned for Float32Array
    return [String(t[8][0]), { dims: readDims(t[1]), data: new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length)) }];
  }),
);

// ---- Collect the layers ----
const layers = [];
const chunks = [];
function add(kind, weight, bias, dims, stride) {
  // One scale per output channel (last dimension) keeps the 8-bit error small.
  const channels = dims.at(-1);
  const scale = new Float32Array(channels);
  weight.forEach((v, i) => (scale[i % channels] = Math.max(scale[i % channels], Math.abs(v) / 127)));
  const small = Int8Array.from(weight, (v, i) => Math.round(v / (scale[i % channels] || 1)));
  chunks.push(Buffer.from(scale.buffer), Buffer.from(Float32Array.from(bias).buffer), Buffer.from(small.buffer), Buffer.alloc((4 - (small.length % 4)) % 4));
  layers.push({ kind, dims, stride });
}

for (const node of graph[1].map(readFields)) {
  const type = String(node[4][0]);
  const inputs = node[1]?.map(String) ?? [];
  if (type === 'Conv') {
    const { dims: [out, inp, h, w], data } = tensors.get(inputs[1]);
    const strides = node[5].map(readFields).find((a) => String(a[1][0]) === 'strides');
    const weight = new Float32Array(data.length); // ONNX: out,in,h,w -> TensorFlow: h,w,in,out
    for (let o = 0, from = 0; o < out; o++)
      for (let i = 0; i < inp; i++)
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) weight[((y * w + x) * inp + i) * out + o] = data[from++];
    add('conv', weight, tensors.get(inputs[2]).data, [h, w, inp, out], list(strides[8])[0]);
  } else if (type === 'Gemm') {
    // Outputs: 7 x race, 2 x gender, 9 x age. The race part is left out on purpose.
    const { dims: [out, inp], data } = tensors.get('fc.weight');
    const weight = new Float32Array(inp * (out - 7));
    for (let o = 7; o < out; o++) for (let i = 0; i < inp; i++) weight[i * (out - 7) + o - 7] = data[o * inp + i];
    add('dense', weight, tensors.get('fc.bias').data.slice(7), [inp, out - 7]);
  }
}
if (layers.length !== 37) throw new Error(`expected 37 layers, found ${layers.length}`);
const bin = Buffer.concat(chunks);
writeFileSync(path.join(outDir, 'fairface.json'), `${JSON.stringify({ layers })}\n`);
writeFileSync(path.join(outDir, 'fairface.bin'), bin);
console.log(`fairface.bin: ${(bin.length / 1e6).toFixed(1)} MB`);
