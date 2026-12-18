import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { build } from 'esbuild';

async function bundle(entry: string, define?: Record<string, string>): Promise<string> {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    define,
    minify: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    loader: { '.woff2': 'dataurl', '.webp': 'dataurl' },
  });
  return result.outputFiles[0].text.trim();
}

async function bundleWithAudio(entry: string, workletEntry: string): Promise<string> {
  const worklet = await bundle(workletEntry);
  const url = 'data:text/javascript;base64,' + Buffer.from(worklet).toString('base64');
  return bundle(entry, { NES_AUDIO_WORKLET_URL: JSON.stringify(url) });
}

// Look up each entry explicitly so a renamed asset fails the build.
function replaceEntry(html: string, entry: string, replacement: string): string {
  if (!html.includes(entry)) throw new Error('Missing entry in nes.htm: ' + entry);
  return html.replace(entry, () => replacement);
}

async function standalonePage(): Promise<string> {
  const [template, app, css, icon, fontLicense] = await Promise.all([
    readFile('nes.htm', 'utf8'),
    bundleWithAudio('dist/src/nes-init.js', 'dist/src/audio-worklet.js'),
    bundle('nes.css'),
    readFile('favicon.ico'),
    readFile('node_modules/@fontsource/press-start-2p/LICENSE', 'utf8'),
  ]);
  let html = replaceEntry(template, 'href="favicon.ico"', `href="data:image/x-icon;base64,${icon.toString('base64')}"`);
  html = replaceEntry(html, '<link rel="stylesheet" href="./nes.css">', `<style>/*\n${fontLicense.trim()}\n*/\n${css}</style>`);
  // A portable copy starts with the file picker even when hosted over HTTP.
  html = html.replace(/ data-default-rom="[^"]*"/, '');
  html = replaceEntry(html, '<script type="module" src="./dist/src/nes-init.js"></script>', `<script type="module">${app}</script>`);
  return html;
}

const playBuild = process.argv[2] === '--play';
const output = playBuild ? (process.argv[3] ?? 'ts-nes-app/nes.min.js') : 'dist/app/index.html';
const content = playBuild
  ? await bundleWithAudio('src/nes-console.ts', 'src/audio-worklet.ts')
  : await standalonePage();

await mkdir(dirname(output), { recursive: true });
await writeFile(output, content);
console.log(`Built ${output} (${Buffer.byteLength(content).toLocaleString('en-US')} bytes)`);
