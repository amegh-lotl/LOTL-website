import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve, relative } from 'node:path';

const root = process.cwd();
const failures = [];
const source = [];
async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) await walk(path);
    else if (/\.(?:js|css|html|svg)$/.test(entry.name)) source.push(path);
  }
}
await walk(resolve(root, 'src'));
source.push(resolve(root, 'index.html'));
const allowedCurrency = new Set(['₹8,100', '₹1,200']);
for (const path of source) {
  const text = await readFile(path, 'utf8');
  const file = relative(root, path);
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const at = `${file}:${index + 1}`;
    if (line.includes('\u2014')) failures.push(`${at}: em dash`);
    if (/\b(?:TODO|FIXME|lorem ipsum|FILL IN OR LEAVE BLANK)\b/i.test(line)) failures.push(`${at}: unfinished placeholder`);
    for (const occurrence of line.matchAll(/\bLOTL\b/g)) {
      const following = line.slice(occurrence.index);
      const isFull = /^LOTL (?:Infra|INFRA)\b/.test(following);
      const isOutline = /(?:footer|wordmark|outline)/i.test(file + line) && /^LOTL(?:<|['"`])/.test(following);
      if (!isFull && !isOutline) failures.push(`${at}: bare brand name outside the explicit footer wordmark exception`);
    }
    for (const amount of line.matchAll(/[₹$€£]\s?[\d,]+/g)) {
      if (!allowedCurrency.has(amount[0])) failures.push(`${at}: currency amount outside the supplied brief: ${amount[0]}`);
    }
    if (/public\/Images|(?:src|href)\s*=\s*['"]\/?Images\//.test(line)) failures.push(`${at}: excluded source material reference`);
  }
  if (/src\/film\//.test(file) && /new Image\(|HTMLImageElement|\.decode\(\)/.test(text)) failures.push(`${file}: legacy HTML image decode in film pipeline`);
  if (/\bCLIP_LIMIT\b/.test(text)) failures.push(`${file}: development clip limit remains`);
}
for (const directory of ['dist/frames', 'dist/Images', 'dist/tools']) {
  const exists = await stat(resolve(root, directory)).then(() => true, () => false);
  if (exists) failures.push(`${directory}: development/source assets must not ship`);
}
console.log(`Checked ${source.length} application source files.`);
console.log('Allowed exceptions: the brief’s LOTL footer outline, LOTL INFRA eyebrow, and supplied portfolio/work currency figures.');
for (const failure of failures) console.error(`FAIL ${failure}`);
if (!failures.length) console.log('PASS source copy and production asset rules');
process.exitCode = failures.length ? 1 : 0;
