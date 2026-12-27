// Runs the FairFace age and gender model (a ResNet-34 network) with the
// TensorFlow.js copy inside the Human library.
// The model files are made by scripts/convert-fairface.mjs.

export const FACE_INPUT = 224; // the model wants 224x224 pixel faces
const BLOCKS = [3, 4, 6, 3]; // ResNet-34: number of blocks per stage
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

export async function loadFairFace(tf, baseUrl) {
  const [{ layers }, bin] = await Promise.all([
    fetch(`${baseUrl}fairface.json`).then((r) => r.json()),
    fetch(`${baseUrl}fairface.bin`).then((r) => r.arrayBuffer()),
  ]);
  let at = 0;
  const weights = layers.map(({ kind, dims, stride }) => {
    const channels = dims.at(-1);
    const size = dims.reduce((a, b) => a * b);
    const scale = new Float32Array(bin, at, channels);
    const bias = new Float32Array(bin, at + channels * 4, channels);
    const small = new Int8Array(bin, at + channels * 8, size);
    at += channels * 8 + Math.ceil(size / 4) * 4;
    const values = Float32Array.from(small, (v, i) => v * scale[i % channels]);
    return { kind, stride, w: tf.tensor(values, dims, 'float32'), b: tf.tensor1d(bias.slice()) };
  });
  const mean = tf.tensor1d(MEAN.map((v) => v * 255));
  const std = tf.tensor1d(STD.map((v) => v * 255));

  // images: tensor [count, 224, 224, 3] with values 0..255.
  // Result: tensor [count, 11]: male, female, then 9 age groups (raw scores).
  return (images) =>
    tf.tidy(() => {
      let next = 0;
      const conv = (x) => {
        const { w, b, stride } = weights[next++];
        return tf.add(tf.conv2d(x, w, stride, (w.shape[0] - 1) / 2, 'NHWC', 1, 'floor'), b);
      };
      let x = tf.relu(conv(tf.div(tf.sub(images, mean), std)));
      x = tf.maxPool(x, 3, 2, 1, 'floor');
      BLOCKS.forEach((count, stage) => {
        for (let block = 0; block < count; block++) {
          const y = conv(tf.relu(conv(x)));
          const shortcut = stage > 0 && block === 0 ? conv(x) : x;
          x = tf.relu(tf.add(y, shortcut));
        }
      });
      const { w, b } = weights[next];
      return tf.add(tf.matMul(tf.mean(x, [1, 2]), w), b);
    });
}
