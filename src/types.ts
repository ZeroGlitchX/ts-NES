// Registers use numbers in execution loops. Bus writes and arithmetic mask to hardware width.

export type Byte = number;
export type Word = number;
export type Address = Word;
export type Opcode = Byte;
export type RomData = Uint8Array | string;
export type Region = "ntsc" | "pal" | "dendy";
export type StatusLogger = (message: string, level?: string) => void;

export interface NesOptions {
  onFrame: (pixels: Uint32Array) => void;
  onAudioSample: ((left: number, right: number) => void) | null;
  onStatusUpdate: (message: string) => void;
  onBatteryRamWrite: (ram: Uint8Array) => void;
  preferredFrameRate: number;
  emulateSound: boolean;
  sampleRate: number;
  region: Region | "auto";
  ramInitPattern: "hardware" | "all_zero" | "all_ff" | "random";
}

export interface MapperContext {
  readonly ppuClock: number;
  readonly scanline: number;
  readonly cycle: number;
  readonly renderingEnabled: boolean;
  readonly v: Word;
  readonly t: Word;
  readonly x: Byte;
  readonly control: Byte;
  readonly mask: Byte;
  readonly controlByte: Byte;
  readonly maskByte: Byte;
  readonly region: string;
  readonly coarseX: number;
  readonly coarseY: number;
  readonly ppuBusAddress: Address;
  ciramReadPage(page: number, offset: Address): Byte;
  ciramWritePage(page: number, offset: Address, value: Byte): void;
  mirrorAddress(address: Address): Address;
}

export interface SpriteTile {
  spriteX: Byte;
  lowByte: Byte;
  highByte: Byte;
  paletteOffset: Byte;
  horizontalMirror: boolean;
  backgroundPriority: boolean;
}
