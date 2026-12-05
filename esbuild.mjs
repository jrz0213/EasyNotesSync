import { build } from 'esbuild';
import { mkdir, copyFile } from 'node:fs/promises';
await mkdir('dist/easynotessync', { recursive: true });
const result = await build({ entryPoints: ['src/main.ts'], bundle: true, platform: 'browser', format: 'cjs', target: 'es2022', external: ['obsidian'], inject: ['src/polyfill.ts'], outfile: 'dist/easynotessync/main.js', logLevel: 'info', metafile: true });
const unexpected = Object.values(result.metafile.outputs).flatMap(output => output.imports).filter(item => item.external && item.path !== 'obsidian');
if (unexpected.length) throw new Error(`Unexpected platform dependencies: ${unexpected.map(item => item.path).join(', ')}`);
for (const file of ['manifest.json', 'styles.css']) await copyFile(file, `dist/easynotessync/${file}`);
