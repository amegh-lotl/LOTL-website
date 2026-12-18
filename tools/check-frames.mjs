// Validates manifest.json and every frame path it implies.
//   node tools/check-frames.mjs                         files on disk: presence, WebP header, pixel size
//   node tools/check-frames.mjs --url=http://host:port  also requests every path over HTTP
import { open, readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const options = Object.fromEntries(process.argv.slice(2).map(arg => { const [k, ...v] = arg.replace(/^--/, '').split('='); return [k, v.length ? v.join('=') : true]; }));
const base = resolve('public/frames/LOTL_Website_Frames');
const manifest = JSON.parse(await readFile(resolve(base, 'manifest.json'), 'utf8'));
const failures = [];
const fail = (message) => { failures.push(message); if (failures.length <= 25) console.error(`FAIL ${message}`); };

/** Width and height from a WebP header (lossy VP8, lossless VP8L or extended VP8X). */
function webpSize(buffer) {
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buffer.toString('ascii', 12, 16);
  if (chunk === 'VP8 ') return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  if (chunk === 'VP8L') {
    const bits = buffer.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 };
  return null;
}

// Manifest structure.
if (manifest.clips.length !== 14) fail(`expected 14 clips, found ${manifest.clips.length}`);
if (manifest.clips.some(clip => /^13_/.test(clip.folder))) fail('clip 13 must be absent');
const numbers = manifest.clips.map(clip => Number(clip.folder.slice(0, 2)));
if (numbers.some((n, i) => i > 0 && n <= numbers[i - 1])) fail(`folders are not in story order: ${numbers.join(', ')}`);
for (const clip of manifest.clips) {
  for (const key of ['desktopFrames', 'mobileFrames', 'scrollVh', 'chapter']) if (!(Number.isFinite(clip[key]) && clip[key] > 0)) fail(`${clip.folder}: ${key} must be a positive number`);
  if (clip.transitionIn !== 'continuous') fail(`${clip.folder}: transition must be continuous`);
}
for (const chapter of Object.keys(manifest.chapters)) {
  const first = manifest.clips.find(clip => clip.chapter === Number(chapter));
  if (!first) fail(`chapter ${chapter} has no clip`);
  else if (!first.chapterTitle) fail(`chapter ${chapter}: first clip ${first.folder} has no chapterTitle`);
  if (!manifest.chapters[chapter].headline) fail(`chapter ${chapter} has no headline`);
}

// Every frame path on disk.
let total = 0;
const paths = [];
for (const clip of manifest.clips) {
  for (const variant of ['desktop', 'mobile']) {
    const directory = resolve(base, clip.folder, variant);
    const files = new Set((await readdir(directory)).filter(name => name.endsWith('.webp')));
    const count = clip[`${variant}Frames`];
    if (files.size !== count) fail(`${clip.folder}/${variant}: expected ${count} frames, found ${files.size}`);
    for (let frame = 1; frame <= count; frame++) {
      const name = clip.pattern.replace(/%0?(\d*)d/, (_, width) => String(frame).padStart(Number(width) || 1, '0'));
      if (!files.has(name)) { fail(`${clip.folder}/${variant}: missing ${name}`); continue; }
      const handle = await open(resolve(directory, name));
      const header = Buffer.alloc(32);
      const { bytesRead } = await handle.read(header, 0, 32, 0);
      const { size } = await handle.stat();
      await handle.close();
      const dims = bytesRead === 32 ? webpSize(header) : null;
      const expectedWidth = manifest[variant].width;
      if (!size) fail(`${clip.folder}/${variant}/${name}: empty file`);
      else if (!dims) fail(`${clip.folder}/${variant}/${name}: not a readable WebP`);
      else if (dims.width !== expectedWidth || dims.height !== Math.round(expectedWidth * 9 / 16)) fail(`${clip.folder}/${variant}/${name}: ${dims.width}x${dims.height}, expected ${expectedWidth}x${Math.round(expectedWidth * 9 / 16)}`);
      paths.push(`${clip.folder}/${variant}/${name}`);
      total++;
    }
  }
}

// Optionally request every path through a running server.
let served = null;
if (typeof options.url === 'string') {
  const root = `${options.url.replace(/\/$/, '')}/frames/LOTL_Website_Frames`;
  served = 0;
  const queue = [...paths];
  await Promise.all(Array.from({ length: 16 }, async () => {
    while (queue.length) {
      const path = queue.shift();
      const response = await fetch(`${root}/${path}`, { method: 'HEAD' }).catch(error => ({ ok: false, status: error.message }));
      if (!response.ok) fail(`HTTP ${response.status} ${path}`);
      else served++;
    }
  }));
}

if (failures.length) {
  console.error(`FAIL ${failures.length} problem(s)`);
  process.exitCode = 1;
} else {
  console.log(`PASS manifest: ${manifest.clips.length} clips in order (13 absent), ${Object.keys(manifest.chapters).length} chapters, all transitions continuous`);
  console.log(`PASS ${total} frame paths present, valid WebP, ${manifest.desktop.width}x${Math.round(manifest.desktop.width * 9 / 16)} desktop / ${manifest.mobile.width}x${Math.round(manifest.mobile.width * 9 / 16)} mobile`);
  if (served !== null) console.log(`PASS ${served} frame paths served over HTTP by ${options.url}`);
}
