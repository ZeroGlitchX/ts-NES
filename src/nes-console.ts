import type { RomData } from "./types.js";

import { NES, Controller, applyCompatibilityFixes, initSaveStates, saveState, loadState } from './index.js';
import { initDebug } from '../debug/debug.js';

// CONSTANTS
const SCREEN_WIDTH = 256;
const SCREEN_HEIGHT = 240;
const FRAMEBUFFER_SIZE = SCREEN_WIDTH * SCREEN_HEIGHT;

const AUDIO_BUFFER_SIZE = 4096; // Samples per batch sent to the worklet
const AUDIO_RING_BUFFER_SIZE = 8192; // Worklet ring buffer (power of two)
const AUDIO_TARGET_BUFFER_MS = 80; // Keep this much audio queued to avoid underruns
const AUDIO_MAX_CATCHUP_FRAMES = 4; // Cap extra frames per tick
const AUDIO_PREFILL_MAX_FRAMES = 8; // Cap initial prefill work

// STATE
let canvasCtx: CanvasRenderingContext2D;
let imageData: ImageData;

// AUDIO
let audioCtx: AudioContext | null = null;
let audioReady: Promise<AudioContext> | null = null;
let gainNode: GainNode | null = null;
let audioWorkletNode: AudioWorkletNode | null = null;
let audioQueuedSamples = 0;
let audioTimeRef = 0;

// Sample Accumulator - batches samples before sending to AudioWorklet
const sampleBatchL = new Float32Array(AUDIO_BUFFER_SIZE);
const sampleBatchR = new Float32Array(AUDIO_BUFFER_SIZE);
let batchPos = 0;

let emulationRunning = false;
let fastForward = false;
let lastFrameTime = 0;
let animationFrame: number | undefined;
let mounted: AbortController | undefined;
type PlaybackListener = (running: boolean, cartridge?: string) => void;
let onPlaybackChange: PlaybackListener | undefined;

function getFrameIntervalMs() {
  const interval = nes && Number.isFinite(nes.frameTime) ? nes.frameTime : (1000 / 60);
  return interval > 0 ? interval : (1000 / 60);
}

// GAMEPAD - Support for 2 players
const gamepadIndices: [number | null, number | null] = [null, null]; // [player1, player2]
const gamepadStates = [
  new Array<boolean>(16).fill(false),
  new Array<boolean>(16).fill(false)
];
const axisStates = [
  { up: false, down: false, left: false, right: false },
  { up: false, down: false, left: false, right: false }
];

// Button mappings for standard controllers
const GAMEPAD_MAP = {
  0: Controller.BUTTON_A, 1: Controller.BUTTON_B,      // 8Bitdo N30: A=0, B=1
  2: Controller.BUTTON_B, 3: Controller.BUTTON_A,      // Standard: X=B, Y=A alt
  8: Controller.BUTTON_SELECT, 9: Controller.BUTTON_START,   // Standard
  10: Controller.BUTTON_SELECT, 11: Controller.BUTTON_START, // 8Bitdo N30
  12: Controller.BUTTON_UP, 13: Controller.BUTTON_DOWN,      // Standard D-pad buttons
  14: Controller.BUTTON_LEFT, 15: Controller.BUTTON_RIGHT
};

const GAMEPAD_BUTTONS = Object.entries(GAMEPAD_MAP).map(([index, button]) => [Number(index), button] as const);

// Axis threshold for D-pad detection
const AXIS_THRESHOLD = 0.5;

// Keyboard mappings for both players
const KEYBOARD_MAP_P1: Partial<Record<number, number>> = {
  38: Controller.BUTTON_UP, 40: Controller.BUTTON_DOWN,       // Arrow keys
  37: Controller.BUTTON_LEFT, 39: Controller.BUTTON_RIGHT,
  65: Controller.BUTTON_A, 81: Controller.BUTTON_A,           // A, Q
  83: Controller.BUTTON_B, 79: Controller.BUTTON_B,           // S, O
  9: Controller.BUTTON_SELECT, 13: Controller.BUTTON_START    // Tab, Enter
};

const KEYBOARD_MAP_P2: Partial<Record<number, number>> = {
  73: Controller.BUTTON_UP, 75: Controller.BUTTON_DOWN,       // I, K
  74: Controller.BUTTON_LEFT, 76: Controller.BUTTON_RIGHT,    // J, L
  85: Controller.BUTTON_A,                                     // U
  72: Controller.BUTTON_B,                                     // H
  78: Controller.BUTTON_SELECT, 77: Controller.BUTTON_START   // N, M
};

// NES
export const nes = new NES({

  onAudioSample(l: number, r: number) {
    // Batch samples for AudioWorklet
    sampleBatchL[batchPos] = l;
    sampleBatchR[batchPos] = r;
    batchPos++;

    // Flush when batch is full
    if (batchPos >= sampleBatchL.length) {
      flushAudio();
    }
  }
});

declare global {
  interface Window {
    nes: NES;
    nesDebug: ReturnType<typeof initDebug>;
  }
}

// The single-file build supplies a data URL for the compiled worklet.
declare const NES_AUDIO_WORKLET_URL: string | undefined;


// AUDIO - Modern AudioWorklet-only implementation
async function initAudio(signal: AbortSignal) {
  const context = new AudioContext({ latencyHint: 'playback' });
  try {
    const moduleUrl = typeof NES_AUDIO_WORKLET_URL === 'string'
      ? NES_AUDIO_WORKLET_URL
      : new URL('./audio-worklet.js', import.meta.url);
    await context.audioWorklet.addModule(moduleUrl);
    signal.throwIfAborted();
    const worklet = new AudioWorkletNode(context, 'nes-audio-processor', {
      numberOfInputs: 0,
      outputChannelCount: [2],
      processorOptions: { bufferSize: AUDIO_RING_BUFFER_SIZE }
    });
    const gain = context.createGain();
    const volume = document.querySelector<HTMLInputElement>('#volume');
    gain.gain.value = volume ? (volume.valueAsNumber / 100) ** 2 : 0.5;
    worklet.connect(gain);
    gain.connect(context.destination);
    nes.opts.sampleRate = context.sampleRate;
    nes.papu.setSampleRate(context.sampleRate, true);
    audioCtx = context;
    gainNode = gain;
    audioWorkletNode = worklet;
    return context;
  } catch (err) {
    await context.close();
    throw err;
  }
}

function resetAudioQueue() {
  audioQueuedSamples = 0;
  audioTimeRef = audioCtx ? audioCtx.currentTime : 0;
}

function syncAudioTime() {
  if (audioCtx) audioTimeRef = audioCtx.currentTime;
}

function updateAudioQueueEstimate() {
  if (!audioCtx) return;
  const now = audioCtx.currentTime;
  if (!audioTimeRef) {
    audioTimeRef = now;
    return;
  }
  const consumed = (now - audioTimeRef) * audioCtx.sampleRate;
  if (consumed <= 0) return;
  audioQueuedSamples = Math.max(0, audioQueuedSamples - consumed);
  audioTimeRef = now;
}

function targetAudioSamples() {
  return audioCtx
    ? Math.floor(audioCtx.sampleRate * (AUDIO_TARGET_BUFFER_MS / 1000))
    : 0;
}

function topUpAudioBuffer(maxFrames: number = AUDIO_MAX_CATCHUP_FRAMES) {
  if (!audioCtx) return;
  const target = targetAudioSamples();
  let guard = maxFrames;
  while ((audioQueuedSamples + batchPos) < target && guard > 0) {
    nes.frame();
    guard--;
  }
}

function flushAudio() {
  if (!audioWorkletNode || batchPos === 0) return;

  // Send current batch to AudioWorklet
  const left = sampleBatchL.subarray(0, batchPos);
  const right = sampleBatchR.subarray(0, batchPos);
  audioWorkletNode.port.postMessage({ type: 'samples', left, right });
  audioQueuedSamples = Math.min(
    audioQueuedSamples + batchPos,
    AUDIO_RING_BUFFER_SIZE - 1
  );
  batchPos = 0;
}

function initAudioToggles(signal: AbortSignal) {
  const buttons = document.querySelectorAll<HTMLButtonElement>('.audio-toggle');
  if (!buttons.length || !nes?.papu) return;

  buttons.forEach((button) => {
    const channel = button.dataset.channel;
    if (!channel) return;
    button.addEventListener('click', () => {
      const active = !button.classList.contains('active');
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
      nes.papu.setChannelSolo(channel, active);
    }, { signal });
  });

  const mixButton = document.getElementById('audio-mix');
  mixButton?.addEventListener('click', () => {
    nes.papu.resetChannelMix();
    buttons.forEach((button) => {
      button.classList.remove('active');
      button.setAttribute('aria-pressed', 'false');
    });
  }, { signal });
}

// MAIN LOOP
function onAnimationFrame(timestamp: number) {
  animationFrame = requestAnimationFrame(onAnimationFrame);
  if (!emulationRunning) return;

  if (!fastForward) {
    const frameIntervalMs = getFrameIntervalMs();
    const elapsed = timestamp - lastFrameTime;
    if (elapsed < frameIntervalMs) return;
    // Clamp lastFrameTime to avoid spiral-of-death after tab suspension
    lastFrameTime = timestamp - (elapsed % frameIntervalMs);
  }

  updateAudioQueueEstimate();

  // Fast Forward: Run multiple frames per update
  const speed = fastForward ? 4 : 1;
  for (let i = 0; i < speed; i++) {
      nes.frame();
  }
  if (!fastForward) {
    topUpAudioBuffer(AUDIO_MAX_CATCHUP_FRAMES);
  }

  flushAudio();

  // Convert the last completed frame once per presentation, including fast-forward.
  const framebuffer = nes.ppu.framebuffer;
  for (let i = 0; i < FRAMEBUFFER_SIZE; i++) {
    const rgb = framebuffer[i];
    const base = i << 2; // << 2 = * 4
    imageData.data[base] = (rgb >> 16) & 0xFF;      // R
    imageData.data[base + 1] = (rgb >> 8) & 0xFF;   // G
    imageData.data[base + 2] = rgb & 0xFF;          // B
    imageData.data[base + 3] = 0xFF;                // A (opaque)
  }
  canvasCtx.putImageData(imageData, 0, 0);

  pollGamepad();
}

// INPUT
function pollGamepadForPlayer(playerIndex: 0 | 1) {
  const gpIndex = gamepadIndices[playerIndex];
  if (gpIndex === null) return;

  const gp = navigator.getGamepads()[gpIndex];
  if (!gp) return;

  const nesPlayer = playerIndex === 0 ? 1 : 2; // NES uses 1-based player numbers
  const gamepadState = gamepadStates[playerIndex];
  const axisState = axisStates[playerIndex];

  // Poll buttons
  for (const [btn, nesBtn] of GAMEPAD_BUTTONS) {
    const pressed = gp.buttons[btn]?.pressed ?? false;
    if (pressed !== gamepadState[btn]) {
      gamepadState[btn] = pressed;
      pressed ? nes.buttonDown(nesPlayer, nesBtn) : nes.buttonUp(nesPlayer, nesBtn);
    }
  }

  // Poll axes for D-pad (8Bitdo N30 and similar controllers)
  if (gp.axes.length >= 2) {
    const xAxis = gp.axes[0];
    const yAxis = gp.axes[1];

    const left = xAxis < -AXIS_THRESHOLD;
    const right = xAxis > AXIS_THRESHOLD;
    const up = yAxis < -AXIS_THRESHOLD;
    const down = yAxis > AXIS_THRESHOLD;

    if (left !== axisState.left) {
      axisState.left = left;
      left ? nes.buttonDown(nesPlayer, Controller.BUTTON_LEFT) : nes.buttonUp(nesPlayer, Controller.BUTTON_LEFT);
    }
    if (right !== axisState.right) {
      axisState.right = right;
      right ? nes.buttonDown(nesPlayer, Controller.BUTTON_RIGHT) : nes.buttonUp(nesPlayer, Controller.BUTTON_RIGHT);
    }
    if (up !== axisState.up) {
      axisState.up = up;
      up ? nes.buttonDown(nesPlayer, Controller.BUTTON_UP) : nes.buttonUp(nesPlayer, Controller.BUTTON_UP);
    }
    if (down !== axisState.down) {
      axisState.down = down;
      down ? nes.buttonDown(nesPlayer, Controller.BUTTON_DOWN) : nes.buttonUp(nesPlayer, Controller.BUTTON_DOWN);
    }
  }
}

function pollGamepad() {
  pollGamepadForPlayer(0); // Player 1
  pollGamepadForPlayer(1); // Player 2
}

function handleKey(callback: NES["buttonDown"], keyCode: number) {
  const p1 = KEYBOARD_MAP_P1[keyCode];
  const p2 = KEYBOARD_MAP_P2[keyCode];
  if (p1 !== undefined) callback(1, p1);
  if (p2 !== undefined) callback(2, p2);
  return p1 !== undefined || p2 !== undefined;
}

// INIT
function nesInit(canvasId: string) {
  const canvas = document.getElementById(canvasId);
  if (!(canvas instanceof HTMLCanvasElement)) return false;

  // Explicitly set internal resolution to match NES output
  canvas.width = SCREEN_WIDTH;
  canvas.height = SCREEN_HEIGHT;

  const context = canvas.getContext('2d');
  if (!context) return false;
  canvasCtx = context;
  imageData = canvasCtx.getImageData(0, 0, SCREEN_WIDTH, SCREEN_HEIGHT);
  canvasCtx.fillStyle = 'black';
  canvasCtx.fillRect(0, 0, SCREEN_WIDTH, SCREEN_HEIGHT);

  return true;
}

async function nesBoot(romData: RomData, signal: AbortSignal) {
  const ready = audioReady ??= initAudio(signal);
  let context: AudioContext;
  try {
    context = await ready;
  } catch (err) {
    if (audioReady === ready) audioReady = null;
    throw err;
  }
  signal.throwIfAborted();

  // Reset audio state
  batchPos = 0;
  resetAudioQueue();
  audioWorkletNode?.port.postMessage({ type: 'reset' });

  // Load ROM - now accepts Uint8Array directly (modern, hardware-accurate)
  nes.loadROM(romData);

  // Apply compatibility fixes (header corrections, etc.)
  applyCompatibilityFixes(nes, logStatus);

  initSaveStates(nes, logStatus, signal);

  // Pre-buffer audio to target to reduce startup underruns
  topUpAudioBuffer(AUDIO_PREFILL_MAX_FRAMES);
  flushAudio();

  // Now start audio playback
  if (context.state === 'suspended') await context.resume();
  signal.throwIfAborted();
  syncAudioTime();

  emulationRunning = true;
  if (animationFrame === undefined) {
    animationFrame = requestAnimationFrame(onAnimationFrame);
  }
}

async function nesLoadData(romData: RomData, name: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!nesInit('nes-canvas')) throw new Error('Canvas rendering is unavailable');
  await nesBoot(romData, signal);
  signal.throwIfAborted();
  hideOverlay();
  for (const control of document.querySelectorAll<HTMLButtonElement>('[data-needs-rom]')) {
    control.disabled = false;
  }
  const surface = document.querySelector<HTMLCanvasElement>('canvas[data-game-keys]');
  if (surface) {
    surface.tabIndex = 0;
    surface.focus({ preventScroll: true });
  }
  onPlaybackChange?.(true, name);
  logStatus('✓ ROM loaded', 'success');
  if (nes.rom) logStatus(`📋 PCB: NES-${nes.rom.getPcbClass()} (Mapper ${nes.rom.mapperType})`, 'info');
}

// UI
function logStatus(msg: string, type = 'info') {
  const s = document.getElementById('status');
  if (!s) return;
  if (s.innerHTML.includes('Waiting')) s.innerHTML = '';
  const line = document.createElement('div');
  line.className = type;
  line.textContent = msg;
  s.append(line);
  const latest = document.getElementById('latest-status');
  if (latest) latest.textContent = msg;
  const details = s.closest('details');
  if (details && type === 'error') details.open = true;
  s.scrollTop = s.scrollHeight;
}

function hideOverlay() {
  const o = document.getElementById('overlay');
  if (o) { o.style.opacity = '0'; setTimeout(() => o.style.display = 'none', 300); }
}

async function startEmulator(defaultRom: string, signal: AbortSignal) {
  logStatus('▶️ Starting...', 'success');
  try {
    const response = await fetch(defaultRom, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    await nesLoadData(new Uint8Array(await response.arrayBuffer()), defaultRom.slice(defaultRom.lastIndexOf('/') + 1), signal);
  } catch (err) {
    if (signal.aborted) return;
    logStatus(`Failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

function handleDrop(e: DragEvent, signal: AbortSignal) {
  e.preventDefault();
  document.getElementById('gameContainer')?.classList.remove('drag-over');

  const file = e.dataTransfer?.files[0];
  if (!file?.name.toLowerCase().endsWith('.nes')) {
    logStatus('❌ Drop a .nes file', 'error');
    return;
  }

  void loadFile(file, signal);
}

async function loadFile(file: File, signal: AbortSignal) {
  logStatus(`📦 Loading: ${file.name}`, 'info');
  try {
    await nesLoadData(new Uint8Array(await file.arrayBuffer()), file.name, signal);
  } catch (err) {
    if (signal.aborted) return;
    logStatus(`❌ ${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

function setVolume(v: number) { if (gainNode) gainNode.gain.value = v * v; }
function pause() {
  emulationRunning = false;
  audioCtx?.suspend();
  onPlaybackChange?.(false);
}
function resume() {
  emulationRunning = true;
  if (audioCtx) {
    audioCtx.resume().then(syncAudioTime);
  }
  onPlaybackChange?.(true);
}

export { pause, resume, setVolume };

// EVENTS
function updateGamepadStatus() {
  const s = document.getElementById('gamepadStatus');
  if (!s) return;

  const p1 = gamepadIndices[0] !== null;
  const p2 = gamepadIndices[1] !== null;

  if (p1 && p2) {
    s.textContent = 'Gamepads: P1 + P2';
    s.className = 'connected';
  } else if (p1) {
    s.textContent = 'Gamepad: P1';
    s.className = 'connected';
  } else if (p2) {
    s.textContent = 'Gamepad: P2';
    s.className = 'connected';
  } else {
    s.textContent = 'Gamepad: Not connected';
    s.className = 'disconnected';
  }
}

// Attach only after the host renders its console. Aborting a mount also
// invalidates file reads, ROM fetches and audio setup still in flight.
export function mountConsole(listener?: PlaybackListener): () => void {
  mounted?.abort();
  onPlaybackChange = listener;
  const session = new AbortController();
  mounted = session;
  const { signal } = session;
  window.nes = nes;
  initDebug(nes, 'F9', signal);

  const keyboardSurface = document.querySelector<HTMLCanvasElement>('canvas[data-game-keys]');
  const heldKeys = new Set<number>();
  function releaseKeys() {
    for (const key of heldKeys) handleKey(nes.buttonUp, key);
    heldKeys.clear();
    fastForward = false;
  }
  document.addEventListener('keydown', e => {
    if (keyboardSurface && e.target !== keyboardSurface) return;
    if (keyboardSurface && e.key === 'Escape') {
      document.getElementById('show-controls')?.focus();
      return;
    }
    if (handleKey(nes.buttonDown, e.keyCode)) {
      e.preventDefault();
      heldKeys.add(e.keyCode);
    }
    if (e.key === 'f' || e.key === 'F') fastForward = true;
  }, { signal });
  document.addEventListener('keyup', e => {
    if (keyboardSurface && e.target !== keyboardSurface) return;
    if (handleKey(nes.buttonUp, e.keyCode)) e.preventDefault();
    heldKeys.delete(e.keyCode);
    if (e.key === 'f' || e.key === 'F') fastForward = false;
  }, { signal });
  keyboardSurface?.addEventListener('blur', releaseKeys, { signal });
  window.addEventListener('blur', releaseKeys, { signal });

  function connectGamepad(index: number) {
    if (gamepadIndices.includes(index)) return;
    const slot = gamepadIndices.indexOf(null);
    if (slot >= 0) gamepadIndices[slot] = index;
    updateGamepadStatus();
  }
  window.addEventListener('gamepadconnected', e => connectGamepad(e.gamepad.index), { signal });

  window.addEventListener('gamepaddisconnected', e => {
    if (gamepadIndices[0] === e.gamepad.index) {
      gamepadIndices[0] = null;
      gamepadStates[0].fill(false);
      axisStates[0] = { up: false, down: false, left: false, right: false };
      updateGamepadStatus();
    } else if (gamepadIndices[1] === e.gamepad.index) {
      gamepadIndices[1] = null;
      gamepadStates[1].fill(false);
      axisStates[1] = { up: false, down: false, left: false, right: false };
      updateGamepadStatus();
    }
  }, { signal });

  window.addEventListener('dragover', e => e.preventDefault(), { signal });
  window.addEventListener('drop', e => e.preventDefault(), { signal });

  const overlay = document.getElementById('overlay');
  const romFile = document.querySelector<HTMLInputElement>('#rom-file');
  const defaultRom = location.protocol !== 'file:' && overlay?.dataset.defaultRom;
  if (defaultRom) {
    const hint = overlay?.querySelector('.sub-text');
    if (hint) hint.textContent = 'Or click to load default ROM';
    overlay?.addEventListener('click', () => void startEmulator(defaultRom, signal), { signal });
  } else {
    overlay?.addEventListener('click', () => romFile?.click(), { signal });
  }
  const gc = document.getElementById('gameContainer');
  if (gc) {
    gc.addEventListener('drop', e => handleDrop(e, signal), { signal });
    gc.addEventListener('dragover', e => { e.preventDefault(); gc.classList.add('drag-over'); }, { signal });
    gc.addEventListener('dragleave', () => gc.classList.remove('drag-over'), { signal });
  }

  // Zapper / Mouse Support
  const canvas = document.getElementById('nes-canvas');
  if (canvas) {
    canvas.style.cursor = 'crosshair';
    canvas.addEventListener('mousemove', e => {
      // Use offsetX/Y to correctly handle CSS borders and padding
      const scaleX = SCREEN_WIDTH / canvas.clientWidth;
      const scaleY = SCREEN_HEIGHT / canvas.clientHeight;
      const x = Math.floor(e.offsetX * scaleX);
      const y = Math.floor(e.offsetY * scaleY);
      if (x >= 0 && x < 256 && y >= 0 && y < 240) {
        nes.zapperMove(x, y);
      }
    }, { signal });
    canvas.addEventListener('mousedown', e => { if (e.button === 0) nes.zapperFireDown(); }, { signal });
    canvas.addEventListener('mouseup', e => { if (e.button === 0) nes.zapperFireUp(); }, { signal });
  }

  const volume = document.querySelector<HTMLInputElement>('#volume');
  volume?.addEventListener('input', () => setVolume(volume.valueAsNumber / 100), { signal });
  initAudioToggles(signal);

  const saveSlot = document.querySelector<HTMLSelectElement>('#save-slot');

  // Save/Load state buttons
  document.getElementById('btn-save')?.addEventListener('click', () => {
    const slot = Number(saveSlot?.value ?? 0);
    saveState(slot);
  }, { signal });

  document.getElementById('btn-load')?.addEventListener('click', () => {
    const slot = Number(saveSlot?.value ?? 0);
    loadState(slot);
  }, { signal });

  document.getElementById('btn-reset')?.addEventListener('click', () => {
    logStatus('🔄 Hard Reset (Power Cycle)', 'info');
    // Reset audio state
    batchPos = 0;
    resetAudioQueue();
    audioWorkletNode?.port.postMessage({ type: 'reset' });
    // True hard reset: re-initializes CPU RAM, PPU VRAM, palette, all registers
    nes.powerOn();
    if (nes.mmap) nes.mmap.loadROM();
    if (audioCtx) syncAudioTime();
  }, { signal });

  // Load ROM button
  document.getElementById('btn-load-rom')?.addEventListener('click', () => {
    romFile?.click();
  }, { signal });

  romFile?.addEventListener('change', () => {
    const file = romFile.files?.[0];
    if (!file) return;
    romFile.value = '';
    if (!file.name.toLowerCase().endsWith('.nes')) {
      logStatus('❌ Please select a .nes file', 'error');
      return;
    }
    void loadFile(file, signal);
  }, { signal });

  for (const pad of navigator.getGamepads?.() ?? []) {
    if (pad?.connected) connectGamepad(pad.index);
  }
  updateGamepadStatus();

  signal.addEventListener('abort', () => {
    if (animationFrame !== undefined) cancelAnimationFrame(animationFrame);
    animationFrame = undefined;
    emulationRunning = false;
    fastForward = false;
    if (audioCtx) void audioCtx.close();
    audioCtx = null;
    audioReady = null;
    audioWorkletNode = null;
    gainNode = null;
    for (const i of [0, 1] as const) {
      nes.controllers[i === 0 ? 1 : 2].currentState = 0;
      gamepadIndices[i] = null;
      gamepadStates[i].fill(false);
      axisStates[i] = { up: false, down: false, left: false, right: false };
    }
    onPlaybackChange = undefined;
    mounted = undefined;
  }, { once: true });
  return () => session.abort();
}
