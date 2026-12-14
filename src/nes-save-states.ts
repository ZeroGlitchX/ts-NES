import type { NES } from "./nes.js";
import type { StatusLogger } from "./types.js";

type Snapshot = ReturnType<NES["toJSON"]>;
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type StateValue = string | number | boolean | null | Uint8Array | Int8Array | Int32Array | Uint32Array
  | StateValue[] | { [key: string]: StateValue };

interface SaveSlot<T> {
  version: number;
  timestamp: number;
  romHash: string;
  data: T;
}

function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readSlot(text: string): SaveSlot<JsonValue> {
  const value: JsonValue = JSON.parse(text);
  if (!isRecord(value) || typeof value.version !== "number" || !isRecord(value.data)) {
    throw new Error("Invalid save state format");
  }
  return {
    version: value.version,
    timestamp: typeof value.timestamp === "number" ? value.timestamp : 0,
    romHash: typeof value.romHash === "string" ? value.romHash : "",
    data: value.data,
  };
}

// Slot indexes and storage keys start at zero. The menu and number keys start at one.
const SAVE_STATE_PREFIX = 'nes_savestate_';
const SAVE_STATE_VERSION = 3; // v3: strict versioned save state format

// References set by init()
let nes: NES | null = null;
let logStatus: StatusLogger = () => {}; // No-op logger for production

// Quick save held in memory (uncompressed for speed)
let quickSaveData: SaveSlot<Snapshot> | null = null;

export function clearQuickSave() {
  quickSaveData = null;
}

// COMPRESSION UTILITIES - Base64 encoding for typed arrays
// Reduces save state size by ~30-40% compared to JSON arrays

/**
 * Encode Uint8Array to Base64 string (more compact than JSON arrays)
 * @param {Uint8Array} uint8Array
 * @returns {string}
 */
function uint8ToBase64(uint8Array: Uint8Array) {
  const CHUNK_SIZE = 0x8000; // 32KB chunks to avoid call stack limits
  let result = '';
  for (let i = 0; i < uint8Array.length; i += CHUNK_SIZE) {
    const chunk = uint8Array.subarray(i, i + CHUNK_SIZE);
    result += String.fromCharCode(...chunk);
  }
  return btoa(result);
}

/**
 * Decode Base64 string to Uint8Array
 * @param {string} base64
 * @returns {Uint8Array}
 */
function base64ToUint8(base64: string) {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Recursively convert typed arrays to Base64 in state object
 * @param {Object} obj
 * @returns {Object}
 */
function compressState(obj: StateValue): JsonValue {
  if (obj === null || obj === undefined) return obj;

  // Handle typed arrays - convert to Base64
  if (obj instanceof Uint8Array) {
    return { __t__: 'u8', __d__: uint8ToBase64(obj) };
  }
  if (obj instanceof Int32Array) {
    const bytes = new Uint8Array(obj.buffer, obj.byteOffset, obj.byteLength);
    return { __t__: 'i32', __d__: uint8ToBase64(bytes) };
  }
  if (obj instanceof Uint32Array) {
    const bytes = new Uint8Array(obj.buffer, obj.byteOffset, obj.byteLength);
    return { __t__: 'u32', __d__: uint8ToBase64(bytes) };
  }
  if (obj instanceof Int8Array) {
    const bytes = new Uint8Array(obj.buffer, obj.byteOffset, obj.byteLength);
    return { __t__: 'i8', __d__: uint8ToBase64(bytes) };
  }

  // Handle regular arrays (may contain typed arrays or primitives)
  if (Array.isArray(obj)) {
    // Check if it's a large numeric array (likely from typed array conversion)
    if (obj.length > 100 && typeof obj[0] === 'number') {
      // Convert to Uint8Array if values are in byte range
      const allBytes = obj.every((v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255);
      if (allBytes) {
        return { __t__: 'u8', __d__: uint8ToBase64(new Uint8Array(obj)) };
      }
    }
    return obj.map(compressState);
  }

  // Handle plain objects
  if (typeof obj === 'object') {
    const result: Record<string, JsonValue> = Object.create(null);
    for (const key in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        result[key] = compressState(obj[key]);
      }
    }
    return result;
  }

  return obj;
}

/**
 * Recursively restore typed arrays from Base64 in state object
 * @param {Object} obj
 * @returns {Object}
 */
function decompressState(obj: JsonValue): JsonValue {
  if (Array.isArray(obj)) return obj.map(decompressState);
  if (!isRecord(obj)) return obj;

  if (typeof obj.__t__ === 'string' && typeof obj.__d__ === 'string') {
    const bytes = base64ToUint8(obj.__d__);
    // Component snapshots use numeric arrays. Accept all historical v3 tags.
    switch (obj.__t__) {
      case 'i8': return Array.from(new Int8Array(bytes.buffer));
      case 'i32': return Array.from(new Int32Array(bytes.buffer));
      case 'u32': return Array.from(new Uint32Array(bytes.buffer));
      default: return Array.from(bytes);
    }
  }
  return Object.fromEntries(Object.entries(obj).map(([key, value]) => [key, decompressState(value)]));
}

function readSnapshot(data: JsonValue): Snapshot {
  const state = decompressState(data);
  if (!isRecord(state) || state.stateVersion !== SAVE_STATE_VERSION) throw new Error("Invalid NES v3 state");
  for (const key of ["cpu", "ppu", "papu", "mmap"]) {
    const component = state[key];
    if (!isRecord(component) || component.stateVersion !== SAVE_STATE_VERSION) {
      throw new Error(`Invalid v3 state for ${key}`);
    }
  }
  // Each component handles optional fields from earlier v3 snapshots in fromJSON.
  return state as Snapshot;
}

/**
 * Get CRC32 hash of ROM for reliable identification
 * Uses the ROM's built-in CRC32 function if available
 * @returns {string}
 */
function getRomHash() {
  if (!nes || !nes.rom) return 'unknown';

  return nes.rom.getCRC32().toString(16).toUpperCase().padStart(8, '0');
}

// PUBLIC API

/**
 * Initialize the save state module
 * @param {NES} nesInstance - The NES emulator instance
 * @param {Function} [logger] - Optional status logger function(msg, type)
 */
export function initSaveStates(nesInstance: NES, logger?: StatusLogger, signal?: AbortSignal) {
  nes = nesInstance;
  if (logger) logStatus = logger;

  // Register keyboard shortcuts
  document.addEventListener('keydown', handleSaveStateKeys, { signal });
}

/**
 * Save current emulator state to localStorage
 * @param {number} slot - Save slot number (0-9)
 * @returns {boolean} Success
 */
export function saveState(slot = 0) {
  if (!nes || !nes.rom) {
    logStatus('❌ No ROM loaded', 'error');
    return false;
  }

  try {
    const rawState = nes.toJSON();
    const compressedState = compressState(rawState);

    const state = {
      version: SAVE_STATE_VERSION,
      timestamp: Date.now(),
      romHash: getRomHash(),
      data: compressedState
    };

    const key = SAVE_STATE_PREFIX + slot;
    const json = JSON.stringify(state);
    localStorage.setItem(key, json);

    // Report size saved
    const sizeKB = (json.length / 1024).toFixed(1);
    logStatus(`💾 State saved to slot ${slot + 1} (${sizeKB} KB)`, 'success');
    return true;
  } catch (err) {
    if (err instanceof Error && err.name === 'QuotaExceededError') {
      logStatus('❌ Save failed: localStorage full', 'error');
    } else {
      logStatus(`❌ Save failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
    return false;
  }
}

/**
 * Load emulator state from localStorage
 * @param {number} slot - Save slot number (0-9)
 * @returns {boolean} Success
 */
export function loadState(slot = 0) {
  if (!nes || !nes.rom) {
    logStatus('❌ No ROM loaded', 'error');
    return false;
  }

  try {
    const key = SAVE_STATE_PREFIX + slot;
    const saved = localStorage.getItem(key);

    if (!saved) {
      logStatus(`❌ No save state in slot ${slot + 1}`, 'error');
      return false;
    }

    const state = readSlot(saved);

    // Strict version compatibility
    if (state.version !== SAVE_STATE_VERSION) {
      logStatus(`❌ Save state version not supported (got v${state.version}, expected v${SAVE_STATE_VERSION})`, 'error');
      return false;
    }

    if (state.romHash && state.romHash !== getRomHash()) {
      logStatus('⚠️ Save state may be from a different ROM', 'warning');
      // Continue anyway - user might be loading intentionally
    }

    nes.fromJSON(readSnapshot(state.data));

    logStatus(`📂 State loaded from slot ${slot + 1}`, 'success');
    return true;
  } catch (err) {
    logStatus(`❌ Load failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    return false;
  }
}

/**
 * Quick save to memory (not persisted, no compression for speed)
 * @returns {boolean} Success
 */
export function quickSave() {
  if (!nes || !nes.rom) {
    logStatus('❌ No ROM loaded', 'error');
    return false;
  }

  // Quick save stores raw state in memory (faster than compression)
  quickSaveData = {
    version: SAVE_STATE_VERSION,
    timestamp: Date.now(),
    romHash: getRomHash(),
    data: nes.toJSON()
  };
  logStatus('⚡ Quick saved', 'success');
  return true;
}

/**
 * Quick load from memory
 * @returns {boolean} Success
 */
export function quickLoad() {
  if (!quickSaveData) {
    logStatus('❌ No quick save', 'error');
    return false;
  }

  if (!nes || !nes.rom) {
    logStatus('❌ No ROM loaded', 'error');
    return false;
  }

  if (quickSaveData.version !== SAVE_STATE_VERSION) {
    logStatus(`❌ Quick save version not supported (got v${quickSaveData.version}, expected v${SAVE_STATE_VERSION})`, 'error');
    return false;
  }

  if (quickSaveData.romHash && quickSaveData.romHash !== getRomHash()) {
    logStatus('⚠️ Quick save may be from a different ROM', 'warning');
  }

  nes.fromJSON(quickSaveData.data);
  logStatus('⚡ Quick loaded', 'success');
  return true;
}

/**
 * Delete a save state
 * @param {number} slot - Save slot number (0-9)
 */
export function deleteState(slot = 0) {
  const key = SAVE_STATE_PREFIX + slot;
  localStorage.removeItem(key);
  logStatus(`🗑️ Slot ${slot + 1} deleted`, 'info');
}

/**
 * List all save states with metadata
 * @returns {Array} Array of {slot, timestamp, romHash, sizeKB}
 */
export function listStates() {
  const states = [];

  for (let i = 0; i < 10; i++) {
    const key = SAVE_STATE_PREFIX + i;
    const saved = localStorage.getItem(key);

    if (saved) {
      try {
        const state = readSlot(saved);
        states.push({
          slot: i,
          timestamp: new Date(state.timestamp).toLocaleString(),
          romHash: state.romHash || 'unknown',
          version: state.version ?? 'unknown',
          sizeKB: (saved.length / 1024).toFixed(1)
        });
      } catch (e) {
        // Corrupted save, skip
      }
    }
  }

  return states;
}

/**
 * Check if a slot has a save state
 * @param {number} slot - Save slot number (0-9)
 * @returns {boolean}
 */
export function hasState(slot = 0) {
  return localStorage.getItem(SAVE_STATE_PREFIX + slot) !== null;
}

/**
 * Get total localStorage usage by save states
 * @returns {{used: number, slots: number}}
 */
export function getStorageUsage() {
  let totalBytes = 0;
  let slotCount = 0;

  for (let i = 0; i < 10; i++) {
    const saved = localStorage.getItem(SAVE_STATE_PREFIX + i);
    if (saved) {
      totalBytes += saved.length;
      slotCount++;
    }
  }

  return {
    usedKB: (totalBytes / 1024).toFixed(1),
    slots: slotCount
  };
}

/**
 * Download save state as a file
 * @param {number} slot - Save slot number
 */
export function downloadState(slot = 0) {
  const key = SAVE_STATE_PREFIX + slot;
  const saved = localStorage.getItem(key);

  if (!saved) {
    logStatus(`❌ No save state in slot ${slot + 1}`, 'error');
    return;
  }

  const blob = new Blob([saved], { type: 'application/json' });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = `savestate_slot${slot + 1}.json`;
  a.click();

  URL.revokeObjectURL(url);
  logStatus(`📥 Downloaded slot ${slot + 1}`, 'success');
}

/**
 * Import save state from file
 * @param {File} file - JSON file to import
 * @param {number} slot - Target slot
 * @returns {Promise<boolean>} Success
 */
export async function importState(file: File, slot = 0): Promise<boolean> {
  try {
    const text = await file.text();
    const state = readSlot(text);
    if (state.version !== SAVE_STATE_VERSION) {
      throw new Error(`Save state version not supported (v${state.version}, expected v${SAVE_STATE_VERSION})`);
    }
    readSnapshot(state.data);
    localStorage.setItem(SAVE_STATE_PREFIX + slot, text);
    logStatus(`📤 Imported to slot ${slot + 1}`, 'success');
    return true;
  } catch (err) {
    logStatus(`❌ Import failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    return false;
  }
}

/**
 * Keyboard shortcut handler
 * F5 = Quick Save, F8 = Quick Load
 * 1-9 = Load slot, Shift+1-9 = Save to slot
 */
function handleSaveStateKeys(e: KeyboardEvent) {
  if (!nes?.rom) return;
  // Ignore if typing in an input
  if (document.activeElement?.tagName === 'INPUT' ||
      document.activeElement?.tagName === 'TEXTAREA') {
    return;
  }

  // F5 = Quick Save
  if (e.keyCode === 116) {
    e.preventDefault();
    quickSave();
  }
  // F8 = Quick Load
  else if (e.keyCode === 119) {
    e.preventDefault();
    quickLoad();
  }
  // Shift + 1-9 = Save to slot
  else if (e.shiftKey && e.keyCode >= 49 && e.keyCode <= 57) {
    e.preventDefault();
    saveState(e.keyCode - 49);
  }
  // 1-9 = Load from slot (no modifiers)
  else if (!e.shiftKey && !e.ctrlKey && !e.altKey && e.keyCode >= 49 && e.keyCode <= 57) {
    e.preventDefault();
    loadState(e.keyCode - 49);
  }
}
