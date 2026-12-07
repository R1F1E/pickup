import { cp, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const www = join(root, 'www');
await rm(www, { recursive: true, force: true });
await mkdir(www, { recursive: true });
for (const file of ['index.html', 'export.js', 'pickup-mark.svg']) {
  await cp(join(root, file), join(www, file));
}
await cp(join(root, 'vendor'), join(www, 'vendor'), { recursive: true });
