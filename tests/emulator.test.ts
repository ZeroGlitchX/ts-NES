import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PlayerInput } from '../src/nes-input.js';
import { NESDebug } from '../debug/debug.js';
import { Controller, NES, ROM } from '../src/index.js';
import { getSupportedMappers } from '../src/mappers/mapper-factory.js';
import { importState, initSaveStates, loadState, saveState } from '../src/nes-save-states.js';

function cartridge(mapper = 0, submapper = 0) {
  const bytes = new Uint8Array(16 + 0x8000 + 0x2000);
  bytes.set([0x4e, 0x45, 0x53, 0x1a, 2, 1, (mapper & 15) << 4, (mapper & 0xf0) | 8, submapper << 4]);
  // Install the same reset loop in every 8 KiB bank.
  for (let start = 16; start < 16 + 0x8000; start += 0x2000) {
    bytes.set([0xe6, 0x17, 0x4c, 0x00, 0xe0], start);
    bytes.set([0, 0xe0, 0, 0xe0, 0, 0xe0], start + 0x1ffa);
  }
  return bytes;
}

test('all 256 opcodes match the JavaScript CPU trace', () => {
  const hash = createHash('sha256');
  for (let opcode = 0; opcode < 256; opcode++) {
    const cpu = new NES().cpu;
    cpu.PC = 0x400;
    cpu.A = 0x82;
    cpu.X = 3;
    cpu.Y = 5;
    cpu.P = 0x65;
    cpu.ram.set([opcode, 0xfe, 0x03], cpu.PC);
    cpu.ram[0xfe] = 0xfc;
    cpu.ram[0xff] = 3;
    const cycles = cpu.step();
    hash.update(JSON.stringify([opcode, cycles, cpu.PC, cpu.A, cpu.X, cpu.Y, cpu.SP, cpu.P, cpu.dataBus]));
    hash.update(cpu.ram);
  }
  // Captured from the pre-port JS implementation using the same register and RAM inputs.
  assert.equal(hash.digest('hex'), 'e66e10edc61d7f2a6f2fcd7839e2f64b86ab61973f31631d595237dd6bf50e2c');
});

test('cartridge bank views share owned storage and preserve legacy binary strings and short images', () => {
  const data = cartridge();
  data[16] = 0x9b;
  data[16 + 0x8000] = 0x87;
  const rom = new ROM(new NES());
  rom.load(data);
  const fromString = new ROM(new NES());
  fromString.load(Buffer.from(data).toString('latin1'));
  assert.equal(rom.getCRC32(), fromString.getCRC32());
  assert.deepEqual(rom.rom, fromString.rom);
  assert.deepEqual(rom.vrom, fromString.vrom);
  assert.equal(rom.rom[1].buffer, rom.prg.buffer);
  assert.equal(rom.vrom[1].buffer, rom.chr.buffer);
  data[16] = 0;
  assert.equal(rom.prg[0], 0x9b);
  rom.load(data.subarray(0, 33));
  assert.equal(rom.prg.byteLength, 0x8000);
  assert.ok(rom.prg.subarray(17).every(byte => byte === 0));
  assert.ok(rom.chr.every(byte => byte === 0));
});

test('key highlights follow combined inputs, including alternate keys and opposite directions', () => {
  const pad = new Controller();
  const inputs = new PlayerInput(pad);
  const changes: number[] = [];
  inputs.onChange = held => changes.push(held);
  const a = 1 << Controller.BUTTON_A;
  const left = 1 << Controller.BUTTON_LEFT;
  const right = 1 << Controller.BUTTON_RIGHT;
  inputs.set(65, a);
  inputs.set(81, a);
  inputs.set('gamepad', a | left);
  inputs.set(65, 0);
  inputs.set(81, 0);
  inputs.set('pad:right', right);
  assert.equal(pad.currentState, a | right);
  inputs.set('pad:right', 0);
  assert.equal(pad.currentState, a | left);
  inputs.clear();
  assert.equal(pad.currentState, 0);
  assert.deepEqual(changes, [a, a | left, a | right, a | left, 0]);
});

test('eject detaches the mapper, clears input and permits a fresh boot', t => {
  t.mock.method(console, 'log', () => {});
  const nes = new NES();
  nes.loadROM(cartridge(4));
  nes.buttonDown(1, Controller.BUTTON_A);
  nes.buttonDown(2, Controller.BUTTON_SELECT);
  nes.zapperFireDown();
  nes.eject();
  assert.equal(nes.rom, null);
  assert.equal(nes.romData, null);
  assert.equal(nes.mmap, null);
  assert.equal(nes.controllers[1].currentState | nes.controllers[2].currentState, 0);
  assert.equal(nes.zapper.fired, false);
  assert.throws(() => nes.toJSON(), /Load a ROM/);
  nes.loadROM(cartridge());
  nes.frame();
  assert.equal(nes.fpsFrameCount, 1);
  assert.equal(nes.break, false);
});

test('controller latch preserves button order and opposite-direction handling', () => {
  const pad = new Controller();
  for (const button of [Controller.BUTTON_A, Controller.BUTTON_DOWN, Controller.BUTTON_UP]) pad.buttonDown(button);
  pad.strobe(1);
  pad.strobe(0);
  pad.buttonUp(Controller.BUTTON_A);
  const buttons = Array.from({ length: 9 }, () => {
    const value = pad.read();
    pad.clock();
    return value;
  });
  assert.deepEqual(buttons, [0x41, 0x40, 0x40, 0x40, 0x41, 0x40, 0x40, 0x40, 0x41]);
});

test('each registered mapper boots and restores its v3 bank mapping', t => {
  t.mock.method(console, 'log', () => {});
  const entries = getSupportedMappers().map(id => [id, 0]);
  entries.push([4, 1]); // MMC6
  for (const [id, submapper] of entries) {
    const nes = new NES();
    nes.loadROM(cartridge(id, submapper));
    nes.frame();
    const state = nes.toJSON();
    const readBanks = () => {
      const mapper = nes.mmap;
      assert.ok(mapper);
      return [0x8000, 0xa000, 0xc000, 0xfffc].map(addr => mapper.peekRam(addr));
    };
    const mapped = readBanks();
    nes.frame();
    nes.fromJSON(state);
    assert.equal(nes.cpu.PC, state.cpu.PC, 'mapper ' + id);
    assert.deepEqual(readBanks(), mapped, 'mapper ' + id);
    assert.equal(nes.ppu.ppuClock, state.ppu.ppuClock);
  }
});

test('debug snapshots leave the MMC5 registers and PPU bus untouched', t => {
  t.mock.method(console, 'log', () => {});
  const nes = new NES();
  nes.loadROM(cartridge(5));
  nes.frame();
  const before = nes.toJSON();
  new NESDebug(nes).outputAll();
  assert.deepEqual(nes.toJSON(), before);
});

test('v3 slots round-trip packed RAM and reject incompatible imports', async t => {
  t.mock.method(console, 'log', () => {});
  const slots = new Map<string, string>();
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => slots.get(key) ?? null,
    setItem: (key: string, value: string) => slots.set(key, value),
  } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() });
  t.after(() => {
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else Reflect.deleteProperty(globalThis, 'document');
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const nes = new NES();
  const image = cartridge();
  nes.loadROM(image);
  nes.frame();
  const messages: string[] = [];
  initSaveStates(nes, message => { messages.push(message); });
  assert.equal(saveState(2), true);
  assert.match(messages.at(-1)!, /saved to slot 3/);
  const saved = slots.get('nes_savestate_2');
  assert.ok(saved);
  assert.equal(JSON.parse(saved).data.cpu.ram.__t__, 'u8');
  const clock = nes.ppu.ppuClock, ram = nes.cpu.ram.slice();
  nes.frame();
  assert.equal(loadState(2), true);
  assert.match(messages.at(-1)!, /loaded from slot 3/);
  assert.deepEqual(nes.cpu.ram, ram);
  assert.equal(nes.ppu.ppuClock, clock);
  assert.equal(await importState(new File([saved], 'slot.json'), 3), true);
  assert.equal(slots.get('nes_savestate_3'), saved);
  assert.equal(await importState(new File(['{"version":2,"data":{}}'], 'old.json'), 3), false);
  assert.equal(slots.get('nes_savestate_3'), saved);
  assert.throws(() => nes.loadROM(cartridge(254)), /Unsupported mapper 254/);
  assert.ok(nes.rom);
  assert.equal(nes.rom.mapperType, 0);
  assert.equal(nes.romData, image);
});

test('the single-file Play module imports in isolation and matches the compiled mappers', async t => {
  t.mock.method(console, 'log', () => {});
  const bundle = await readFile(new URL('../../ts-nes-app/nes.min.js', import.meta.url), 'utf8');
  assert.match(bundle, /data:text\/javascript;base64,/);
  const url = 'data:text/javascript;base64,' + Buffer.from(bundle).toString('base64');
  const play: typeof import('../src/nes-console.js') = await import(url);
  assert.equal(typeof play.mountConsole, 'function');
  const reference = new NES();
  for (const [id, submapper] of [...getSupportedMappers().map(id => [id, 0]), [4, 1]]) {
    const bytes = cartridge(id, submapper);
    reference.loadROM(bytes);
    play.nes.loadROM(bytes);
    reference.frame();
    play.nes.frame();
    assert.deepEqual(play.nes.toJSON(), reference.toJSON(), `mapper ${id}.${submapper}`);
  }
});
