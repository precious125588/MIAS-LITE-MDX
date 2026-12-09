'use strict';
// Checks .fulldpch image prep: square 720x720 JPEG, whole image kept (no crop), small images enlarged,
// works through sharp and through the jimp fallback.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const start = src.indexOf('async function __miasFullDpChannelBuffer(');
const end = src.indexOf('globalThis["__miasFullDpChannelBuffer"]', start);
assert(start > 0 && end > start, '__miasFullDpChannelBuffer not found');
const fnSrc = src.slice(start, end);
assert(/__miasFullDpChannelBuffer\(_img\)/.test(src), '.fulldpch must use __miasFullDpChannelBuffer');

function load(requireFn) {
  const ctx = { require: requireFn, Buffer, setTimeout, Math, String, Error, TypeError, Promise };
  vm.createContext(ctx);
  vm.runInContext(fnSrc + '\nthis.fn = __miasFullDpChannelBuffer;', ctx);
  return ctx.fn;
}

(async () => {
  const sharp = require('sharp');
  const Jimp = require('jimp');
  // red image with a blue 20px stripe at each end, so cropping is detectable
  const make = async (w, h) => sharp({ create: { width: w, height: h, channels: 3, background: '#ff0000' } })
    .composite([
      { input: await sharp({ create: { width: w > h ? 20 : w, height: w > h ? h : 20, channels: 3, background: '#0000ff' } }).png().toBuffer(), left: 0, top: 0 },
      { input: await sharp({ create: { width: w > h ? 20 : w, height: w > h ? h : 20, channels: 3, background: '#0000ff' } }).png().toBuffer(), left: w > h ? w - 20 : 0, top: w > h ? 0 : h - 20 },
    ]).jpeg({ quality: 95 }).toBuffer();
  const viaSharp = load(require);
  const viaJimp = load((m) => { if (m === 'sharp') throw new Error('no sharp'); return require(m); });
  for (const [name, fn] of [['sharp', viaSharp], ['jimp', viaJimp]]) {
    for (const [w, h] of [[1600, 900], [900, 1600], [300, 200], [720, 720]]) {
      const out = await fn(await make(w, h));
      assert(out[0] === 0xff && out[1] === 0xd8, `${name} ${w}x${h}: not JPEG`);
      const { data, info } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
      assert.strictEqual(info.width, 720); assert.strictEqual(info.height, 720);
      const px = (x, y) => { const i = (y * 720 + x) * 3; return [data[i], data[i + 1], data[i + 2]]; };
      // the fitted image spans the full 720 along its long side; both blue edges must survive
      const landscape = w > h;
      const s = 720 / Math.max(w, h);
      const edge = Math.max(2, Math.floor(10 * s));
      const a = landscape ? px(edge, 360) : px(360, edge);
      const b = landscape ? px(719 - edge, 360) : px(360, 719 - edge);
      assert(a[2] > 150 && a[0] < 110, `${name} ${w}x${h}: first edge cropped ${a}`);
      assert(b[2] > 150 && b[0] < 110, `${name} ${w}x${h}: last edge cropped ${b}`);
      const c = px(360, 360);
      assert(c[0] > 200 && c[2] < 60, `${name} ${w}x${h}: centre wrong ${c}`);
    }
  }
  await assert.rejects(viaSharp(Buffer.alloc(0)));
  console.log('fullDpChannel tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
