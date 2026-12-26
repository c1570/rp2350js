// Builds dist/index.html: the whole debugger in one file that also works from file://.
// Usage: node demo/cnm/web/build.mjs
import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const path = (name) => fileURLToPath(new URL(name, import.meta.url));

async function bundle(entry, define = {}) {
  const { outputFiles } = await build({
    entryPoints: [path(entry)],
    bundle: true,
    minify: true,
    write: false,
    format: 'iife',
    target: 'es2020',
    logOverride: { 'direct-eval': 'silent' }, // in a branch that only runs under Node
    define,
    // The chips import the Node firmware loaders, which the page doesn't use.
    alias: {
      fs: path('../../web/src/shims/fs-stub.ts'),
      uf2: path('../../web/src/shims/uf2-stub.ts'),
    },
  });
  return outputFiles[0].text;
}

const worker = await bundle('src/worker.ts');
const script = await bundle('src/main.ts', { WORKER_SOURCE: JSON.stringify(worker) });
const board = (await readFile(path('public/breadbox.jpg'))).toString('base64');
const parts = {
  '/*STYLE*/': await readFile(path('src/style.css'), 'utf-8'),
  '/*BOARD*/': `data:image/jpeg;base64,${board}`,
  '/*SCRIPT*/': script.replace(/<\/script/gi, '<\\/script'),
};
let html = await readFile(path('src/index.html'), 'utf-8');
for (const [mark, text] of Object.entries(parts)) html = html.replace(mark, () => text);
await mkdir(path('dist'), { recursive: true });
await writeFile(path('dist/index.html'), html);
console.log(`demo/cnm/web/dist/index.html: ${(html.length / 1e6).toFixed(1)} MB`);
