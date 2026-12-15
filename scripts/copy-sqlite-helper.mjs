import { chmod, copyFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = resolve(root, 'src/storage/sqlite-boot-helper.mjs');
const target = resolve(root, 'dist/storage/sqlite-boot-helper.mjs');
await mkdir(dirname(target), { recursive: true });
await copyFile(source, target);
await chmod(target, 0o644);
