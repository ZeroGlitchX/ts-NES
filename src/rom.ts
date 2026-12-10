// Parses and manages NES ROM data, including iNES header parsing,
// PRG-ROM and CHR-ROM loading, and mapper creation.

import type { NES } from "./nes.js";
import type { Region, RomData } from "./types.js";

import { createMapper, isMapperSupported } from "./mappers/mapper-factory.js";

const crcTable = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = ((c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1));
    }
    table[i] = c;
  }
  return table;
})();

export class ROM {
  mmc3RevA?: boolean;
  mapperName: string[];
  trainerData: Uint8Array | null = null;

  // Mirroring types (match PPU expectations):
  readonly HORIZONTAL_MIRRORING = 0;  // PPU mode 0
  readonly VERTICAL_MIRRORING = 1;    // PPU mode 1
  readonly SINGLESCREEN_MIRRORING_A = 2; // PPU mode 2
  readonly SINGLESCREEN_MIRRORING_B = 3; // PPU mode 3
  readonly FOURSCREEN_MIRRORING = 4;     // PPU mode 4

  header = new Uint8Array(0);
  rom: Uint8Array[] = [];      // Legacy: array of 16KB bank arrays
  vrom: Uint8Array[] = [];     // Legacy: array of 4KB bank arrays

  // Flat arrays for efficient mapper access
  prg = new Uint8Array(0);      // Flat Uint8Array of all PRG-ROM
  chr = new Uint8Array(0);      // Flat Uint8Array of all CHR-ROM

  romCount = 0;
  vromCount = 0;
  mirroring = 0;
  batteryRam = false;
  trainer = false;
  fourScreen = false;
  mapperType = 0;
  valid = false;
  regionHint: Region = "ntsc";

  // NES 2.0 extended fields (-1 = iNES 1.0, use defaults)
  isNES2 = false;
  submapper = 0;
  prgRamSizeBytes = -1;    // Volatile PRG-RAM
  prgNvRamSizeBytes = -1;  // Battery-backed PRG-RAM
  chrRamSizeBytes = -1;    // Volatile CHR-RAM
  chrNvRamSizeBytes = -1;  // Battery-backed CHR-RAM

  constructor(public nes: NES) {
    this.mapperName = new Array<string>(92).fill("Unknown Mapper");
    this.mapperName[0] = "NROM -Direct Access";
    this.mapperName[1] = "Nintendo MMC1";
    this.mapperName[2] = "UNROM";
    this.mapperName[3] = "CNROM";
    this.mapperName[4] = "Nintendo MMC3";
    this.mapperName[5] = "Nintendo MMC5";
    this.mapperName[6] = "FFE F4xxx";
    this.mapperName[7] = "AOROM";
    this.mapperName[9] = "Nintendo MMC2";
    this.mapperName[11] = "Color Dreams Chip";
    this.mapperName[25] = "Konami VRC4b";
    this.mapperName[34] = "32kB ROM switch";
    this.mapperName[47] = "NES-QJ Chip";
    this.mapperName[66] = "GxROM Chip";
    this.mapperName[69] = "SunSoft5 FME-7 Chip";
    this.mapperName[79] = "NINA-03/NINA-06 Chip";
    this.mapperName[206] = "DxROM";
  }

  load(data: RomData) {
    // Modern path: Support Uint8Array directly (preferred)
    // Legacy path: Support string for backward compatibility
    const isUint8Array = data instanceof Uint8Array;

    // Validate iNES header magic bytes
    if (isUint8Array) {
      if (data.length < 16 || data[0] !== 0x4E || data[1] !== 0x45 || data[2] !== 0x53 || data[3] !== 0x1A) {
        throw new Error("Not a valid NES ROM (invalid header signature).");
      }
    } else {
      if (data.indexOf("NES\x1a") === -1) {
        throw new Error("Not a valid NES ROM.");
      }
    }

    this.header = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      this.header[i] = isUint8Array ? data[i] : (data.charCodeAt(i) & 0xff);
    }
    this.romCount = this.header[4];
    this.vromCount = this.header[5] * 2; // Each CHR bank is 4KB, header gives 8KB units
    this.mirroring = (this.header[6] & 1) !== 0 ? 1 : 0;
    this.batteryRam = (this.header[6] & 2) !== 0;
    this.trainer = (this.header[6] & 4) !== 0;
    this.fourScreen = (this.header[6] & 8) !== 0;


    // Check for NES 2.0 header format
    const isNES2 = (this.header[7] & 0x0c) === 0x08;
    if (isNES2) {
      // iNES 2.0 format
      this.isNES2 = true;

      // Byte 6-8: Full 12-bit mapper number
      const mapperBase = (this.header[6] >> 4) | (this.header[7] & 0xf0);
      const mapperMSB = this.header[8] & 0x0f;
      this.mapperType = (mapperMSB << 8) | mapperBase;

      // Byte 8 bits 4-7: Submapper number
      this.submapper = (this.header[8] >> 4) & 0x0F;

      // Byte 9: Extended PRG-ROM / CHR-ROM sizes
      const prgMsb = this.header[9] & 0x0F;
      const chrMsb = (this.header[9] >> 4) & 0x0F;
      if (prgMsb < 15) {
        this.romCount = (prgMsb << 8) | this.header[4];
      } else {
        // Exponent/multiplier mode: size = 2^E * (MM*2 + 1)
        const E = (this.header[4] >> 2) & 0x3F;
        const MM = this.header[4] & 0x03;
        this.romCount = Math.ceil((Math.pow(2, E) * (MM * 2 + 1)) / 16384);
      }
      if (chrMsb < 15) {
        this.vromCount = ((chrMsb << 8) | this.header[5]) * 2;
      } else {
        const E = (this.header[5] >> 2) & 0x3F;
        const MM = this.header[5] & 0x03;
        this.vromCount = Math.ceil((Math.pow(2, E) * (MM * 2 + 1)) / 4096);
      }

      // Byte 10: PRG-RAM sizes (shift count; size = 64 << shift, 0 = none)
      const prgRamShift = this.header[10] & 0x0F;
      const prgNvRamShift = (this.header[10] >> 4) & 0x0F;
      this.prgRamSizeBytes = prgRamShift === 0 ? 0 : (64 << prgRamShift);
      this.prgNvRamSizeBytes = prgNvRamShift === 0 ? 0 : (64 << prgNvRamShift);

      // Byte 11: CHR-RAM sizes (same formula)
      const chrRamShift = this.header[11] & 0x0F;
      const chrNvRamShift = (this.header[11] >> 4) & 0x0F;
      this.chrRamSizeBytes = chrRamShift === 0 ? 0 : (64 << chrRamShift);
      this.chrNvRamSizeBytes = chrNvRamShift === 0 ? 0 : (64 << chrNvRamShift);

      // Byte 12 bits 0-1: CPU/PPU timing
      // 0=NTSC, 1=PAL, 2=multi-region, 3=Dendy
      const timing = this.header[12] & 0x03;
      if (timing === 1) {
        this.regionHint = "pal";
      } else if (timing === 3) {
        this.regionHint = "dendy";
      } else {
        this.regionHint = "ntsc";
      }
    } else {
      // iNES 1.0 format
      this.mapperType = (this.header[6] >> 4) | (this.header[7] & 0xf0);

      // Heuristic for "PlayChoice-10" or other headers with garbage in bytes 8-15
      let isDirty = false;
      for (let i = 8; i < 16; i++) {
        if (this.header[i] !== 0) {
          isDirty = true;
          break;
        }
      }
      if (isDirty) {
        this.mapperType &= 0x0f; // Trust only the lower 4 bits of the mapper number.
      }

      // iNES 1.0 byte 9 bit 0: 0=NTSC, 1=PAL (often unreliable; best-effort only)
      this.regionHint = (this.header[9] & 0x01) ? "pal" : "ntsc";
    }

    // Copy each region once. Short images retain the loader's zero padding.
    let offset = 16;
    const readBytes = (size: number) => {
      const bytes = new Uint8Array(size);
      if (typeof data === "string") {
        const count = Math.min(size, data.length - offset);
        for (let i = 0; i < count; i++) bytes[i] = data.charCodeAt(offset + i);
      } else {
        bytes.set(data.subarray(offset, offset + size));
      }
      offset += size;
      return bytes;
    };

    this.trainerData = this.trainer ? readBytes(512) : null;
    this.prg = readBytes(this.romCount * 0x4000);
    this.chr = readBytes(this.vromCount * 0x1000);
    // Legacy bank indexing shares the cartridge's flat storage.
    this.rom = Array.from({ length: this.romCount }, (_, i) =>
      this.prg.subarray(i * 0x4000, (i + 1) * 0x4000));
    this.vrom = Array.from({ length: this.vromCount }, (_, i) =>
      this.chr.subarray(i * 0x1000, (i + 1) * 0x1000));

    this.valid = true;
  }

  getMirroringType() {
    if (this.fourScreen) return this.FOURSCREEN_MIRRORING;

    // iNES format: bit 0 of header[6]
    // 0 = Horizontal Mirroring
    // 1 = Vertical Mirroring
    return this.mirroring === 0 ? this.HORIZONTAL_MIRRORING : this.VERTICAL_MIRRORING;
  }

  getRegionHint() {
    return this.regionHint || "ntsc";
  }

  getMapperName() {
    if (this.mapperType >= 0 && this.mapperType < this.mapperName.length) {
      return this.mapperName[this.mapperType];
    }
    return "Unknown Mapper, " + this.mapperType;
  }

  // Returns the likely PCB class based on Mapper ID and ROM characteristics.
  getPcbClass() {
    switch (this.mapperType) {
      case 0: return (this.romCount === 1) ? "NROM-128" : "NROM-256";
      case 1: return "MMC1 (SxROM)";
      case 2: return "UNROM (UxROM)";
      case 3: return "CNROM";
      case 4: return "MMC3 (TxROM)";
      case 5: return "MMC5 (ExROM)";
      case 6: return "FFE F4xxx";
      case 7: return "AxROM";
      case 9: return "MMC2 (PxROM)";
      case 11: return "Color Dreams";
      case 25: return "VRC4";
      case 34: return "BNROM";
      case 47: return "NES-QJ";
      case 66: return "GxROM";
      case 69: return "FME-7 Chip";
      case 79: return "NINA-03/NINA-06";
      case 206: return "DxROM";
      default: return `Mapper ${this.mapperType}`;
    }
  }

  // Calculate CRC32 checksum of the ROM data (PRG + CHR)
  // Used for identifying specific game dumps to apply compatibility fixes. 
  getCRC32() {
    let crc = -1;
    const data = [this.prg, this.chr];
    for (const buffer of data) {
      if (!buffer) continue;
      for (let i = 0; i < buffer.length; i++) {
        crc = (crc >>> 8) ^ crcTable[(crc ^ buffer[i]) & 0xFF];
      }
    }
    return (crc ^ -1) >>> 0;
  }

  mapperSupported() {
    return isMapperSupported(this.mapperType, this.submapper) || isMapperSupported(this.mapperType);
  }

  createMapper() {
    // Pass 'this' as the cartridge (ROM contains all the data)
    // Also pass NES reference explicitly for safety
    return createMapper(this.mapperType, this, this.nes);
  }
}
