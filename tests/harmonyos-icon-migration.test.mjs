import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';

const read = path => readFileSync(new URL('../' + path, import.meta.url));
const host = 'harmonyos/host/';
const scopes = ['AppScope/resources/base/media/', 'entry/src/main/resources/base/media/'];
const source = 'docs/assets/brand/dsh-tavern-app-icon.svg';
const backgroundRect = '<rect x="0" y="0" width="200" height="200" rx="44" fill="#fbf3e4"/>';
const defaultHash = '079a3f9b4a549997874e06798233ced96fee7cf8902ace429ad9872a61b581ea';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
// Offline raster exports visually checked against the original three-glass brand.
// These pins bind the actually referenced PNGs, not only the provenance SVGs.
const reviewedExports = {
  foreground: '2ed76f942410cae0f6d253d9f65a44a57bd0dc0bf6d277a1637dc4707b2da4e4',
  background: '0c793d5b71071d1b7d0312a5ef9e98807a232610b17d6cdbd8890558e0b121de',
  icon_preview: '5505bce61e201c0cef2a3962ba6ba7f74168bb1c897ede2742e3201782696017',
  icon_preview_circle: '933bcc156cd384d4d2ed1f1b32f214e629d94a3c6f30416b5274c5908df3d006',
};

// Decode the shipped non-interlaced RGBA PNGs without an optional imaging dependency.
function rgba(bytes) {
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  assert.equal(width, 512); assert.equal(height, 512);
  assert.equal(bytes[24], 8); assert.equal(bytes[25], 6); assert.equal(bytes[28], 0);
  const chunks = [];
  for (let at = 8; at < bytes.length;) {
    const size = bytes.readUInt32BE(at);
    if (bytes.toString('ascii', at + 4, at + 8) === 'IDAT') chunks.push(bytes.subarray(at + 8, at + 8 + size));
    at += size + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks)), stride = width * 4;
  assert.equal(raw.length, height * (stride + 1));
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]; assert.ok(filter <= 4);
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x;
      const a = x >= 4 ? pixels[i - 4] : 0;
      const b = y ? pixels[i - stride] : 0;
      const c = y && x >= 4 ? pixels[i - stride - 4] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const predict = [0, a, b, Math.floor((a + b) / 2), pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
      pixels[i] = (raw[y * (stride + 1) + 1 + x] + predict) & 255;
    }
  }
  return pixels;
}

test('application and home ability resolve the same branded layered icon, not the default placeholder', () => {
  const app = JSON.parse(read(host + 'AppScope/app.json5')).app;
  const entry = JSON.parse(read(host + 'entry/src/main/module.json5')).module;
  const ability = entry.abilities.find(item => item.skills?.some(skill => skill.actions?.includes('ohos.want.action.home')));
  assert.equal(app.icon, '$media:layered_image');
  assert.equal(ability.icon, app.icon);
  assert.equal(ability.startWindowIcon, '$media:startIcon');
  const brand = read(source).toString();
  assert.equal(sha(read(source)), '76052b8b52a5351fa240d2320f6a26bfec2bde37d83184e8dbabdff35a3a72f1');
  assert.ok(brand.includes(backgroundRect));
  const expectedForeground = brand.replace(backgroundRect, '<g transform="translate(32 32) scale(0.68)">').replace('</svg>', '</g></svg>') + '\n';
  const expectedBackground = '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 200 200"><rect width="200" height="200" fill="#fbf3e4"/></svg>\n';
  for (const scope of scopes) {
    const layered = JSON.parse(read(host + scope + 'layered_image.json'))['layered-image'];
    assert.deepEqual(layered, { background: '$media:background', foreground: '$media:foreground' });
    for (const name of ['foreground', 'background']) {
      const bytes = read(host + scope + name + '.png');
      assert.notEqual(sha(bytes), defaultHash, name + ' must not be the original 1x1 placeholder');
      rgba(bytes);
      assert.deepEqual(bytes, read(host + scopes[0] + name + '.png'), 'AppScope and entry must ship identical pixels');
    }
    for (const [name, hash] of Object.entries(reviewedExports)) {
      assert.equal(sha(read(host + scope + name + '.png')), hash, name + ' must match the reviewed brand export');
    }
    assert.equal(read(host + scope + 'foreground_source.svg').toString(), expectedForeground, 'only background extraction and safe-area scaling may change the original artwork');
    assert.equal(read(host + scope + 'background_source.svg').toString(), expectedBackground);
    assert.doesNotMatch(read(host + scope + 'foreground_source.svg').toString(), /<(?:text|image|foreignObject)\b|href=|url\(/i);
  }
  const foreground = rgba(read(host + scopes[0] + 'foreground.png'));
  const background = rgba(read(host + scopes[0] + 'background.png'));
  let painted = 0, transparent = 0;
  for (let y = 0; y < 512; y++) for (let x = 0; x < 512; x++) {
    const i = (y * 512 + x) * 4;
    assert.deepEqual([...background.subarray(i, i + 4)], [251, 243, 228, 255]);
    if (foreground[i + 3]) {
      painted++;
      assert.ok(Math.hypot(x + 0.5 - 256, y + 0.5 - 256) <= 160, 'all foreground pixels must fit the central 320px safe circle');
    } else transparent++;
  }
  assert.ok(painted > 10000 && transparent > 150000, 'real artwork with transparent padding, not a solid square');
  assert.deepEqual(read(host + scopes[1] + 'startIcon.png'), read(host + scopes[1] + 'icon_preview.png'), 'launch icon must match the unmasked layer composite');
});
