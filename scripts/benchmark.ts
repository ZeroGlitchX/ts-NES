import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { NES, ROM } from '../src/index.js';

const filename = process.argv[2];
if (!filename) {
  console.error('Usage: npm run bench -- path/to/game.nes');
  process.exit(1);
}

const bytes = new Uint8Array(await readFile(filename));
const nes = new NES();

function medianTiming(operation: () => void, warmup: number, samples: number) {
  for (let i = 0; i < warmup; i++) operation();
  const times = [];
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    operation();
    times.push(performance.now() - start);
  }
  return times.sort((a, b) => a - b)[Math.floor(samples / 2)];
}

const parseMs = medianTiming(() => new ROM(nes).load(bytes), 20, 121);
nes.loadROM(bytes);
for (let i = 0; i < 100; i++) nes.frame();
const batchSize = 60;
const batchMs = medianTiming(() => {
  for (let i = 0; i < batchSize; i++) nes.frame();
}, 0, 7);

console.log(`${filename} (${bytes.length} bytes), ${nes.ppu.region.toUpperCase()}, audio enabled`);
console.log(`Median ROM parse: ${parseMs.toFixed(3)} ms`);
console.log(`Median headless frame: ${(batchMs / batchSize).toFixed(3)} ms`);
