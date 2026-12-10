// NES CPU (2A03 / 6502-derived)
// Mesen-aligned baseline with mapper-agnostic CPU core + required hook points

import type { NES } from "./nes.js";
import type { Address, Byte, Opcode, Word } from "./types.js";

const enum Flag {
  Carry = 0x01,
  Zero = 0x02,
  Interrupt = 0x04,
  Decimal = 0x08,
  Break = 0x10,
  Reserved = 0x20,
  Overflow = 0x40,
  Negative = 0x80,
}

const enum Vector {
  Nmi = 0xFFFA,
  Reset = 0xFFFC,
  Irq = 0xFFFE,
}

export const enum AddressMode {
  None = 0,
  Acc = 1,
  Imp = 2,
  Imm = 3,
  Rel = 4,
  Zero = 5,
  ZeroX = 6,
  ZeroY = 7,
  Ind = 8,
  IndX = 9,
  IndY = 10,
  IndYW = 11,
  Abs = 12,
  AbsX = 13,
  AbsXW = 14,
  AbsY = 15,
  AbsYW = 16,
  Other = 17,
}

const enum Register { A = "A", X = "X", Y = "Y" }
const enum BusAddress {
  Ppu = 0x2000,
  Apu = 0x4000,
  OamDma = 0x4014,
  ApuStatus = 0x4015,
  Controller1 = 0x4016,
  Controller2 = 0x4017,
  Cartridge = 0x4018,
}

type OpcodeHandler = (this: CPU) => void;
type Row<T> = readonly [T, T, T, T, T, T, T, T, T, T, T, T, T, T, T, T];

export class CPU {

  // Public RAM view used by diagnostics.
  ram = new Uint8Array(0x800);

  // Debug compatibility mirror (legacy tools probe cpu.mem directly).
  mem = new Uint8Array(0x10000);

  // Registers
  A: Byte = 0;
  X: Byte = 0;
  Y: Byte = 0;
  SP: Byte = 0xFD;
  P: Byte = Flag.Interrupt;
  PC: Word = 0;

  // Bus/open-bus latch
  dataBus: Byte = 0;

  // Interrupt lines/state
  nmiFlag = false;
  irqFlag = 0;
  irqMask = 0xFF;

  prevRunIrq = false;
  runIrq = false;
  prevNmiFlag = false;
  prevNeedNmi = false;
  needNmi = false;

  // Cycle accounting
  cycleCount = 0;
  cycleOffset = 0;
  cyclesThisStep = 0;

  // Mesen-style clock divider metadata (kept for compatibility/debug)
  startClockCount = 6;
  endClockCount = 6;
  ppuOffset = 0;

  // Instruction decode state
  instAddrMode: AddressMode = AddressMode.None;
  operand: Word = 0;

  // DMA / halt state
  cyclesToHalt = 0;

  // Bus access mode marker (debug-friendly)
  writeCycleActive = false;

  // IRQ constants exposed for APU/PPU integration.
  readonly IRQ_NMI = 1;
  readonly IRQ_NORMAL = 2;
  readonly IRQ_DMC = 4;
  readonly IRQ_EXTERNAL = 8;

  readonly opTable: readonly OpcodeHandler[] = OPCODES;
  readonly addrModeTable: Readonly<Uint8Array> = ADDRESS_MODES;

  constructor(readonly nes: NES) {
    // Initialize deterministic RAM pattern once; reset/powerOn control CPU state.
    this._initRam();
  }

  // ===========================================================================
  // RESET / POWER
  // ===========================================================================

  _resolveRegion() {
    if (this.nes && this.nes.ppu && this.nes.ppu.region) {
      return String(this.nes.ppu.region).toLowerCase();
    }
    return "ntsc";
  }

  _setMasterClockDivider(region: string) {
    const normalized = String(region || "ntsc").toLowerCase();

    if (normalized === "pal") {
      this.startClockCount = 8;
      this.endClockCount = 8;
    } else if (normalized === "dendy") {
      this.startClockCount = 7;
      this.endClockCount = 8;
    } else {
      this.startClockCount = 6;
      this.endClockCount = 6;
    }
  }

  _initRam() {
    const pattern = this.nes && this.nes.opts ? this.nes.opts.ramInitPattern : "hardware";

    if (pattern === "all_ff") {
      this.ram.fill(0xFF);
      return;
    }

    if (pattern === "all_zero") {
      this.ram.fill(0x00);
      return;
    }

    if (pattern === "random") {
      for (let i = 0; i < this.ram.length; i++) {
        this.ram[i] = (Math.random() * 256) | 0;
      }
      return;
    }

    // Hardware-like repeating pattern.
    for (let i = 0; i < this.ram.length; i++) {
      this.ram[i] = ((i & 1) ^ ((i >> 3) & 1)) ? 0xFF : 0x00;
    }
  }

  _resetInternalState() {
    this.nmiFlag = false;
    this.irqFlag = 0;

    this.prevRunIrq = false;
    this.runIrq = false;
    this.prevNmiFlag = false;
    this.prevNeedNmi = false;
    this.needNmi = false;

    this.cyclesToHalt = 0;
    this.writeCycleActive = false;

    this.instAddrMode = AddressMode.None;
    this.operand = 0;
  }

  _setResetVector() {
    const lo = this._rawRead(Vector.Reset);
    const hi = this._rawRead((Vector.Reset + 1) & 0xFFFF);
    this.PC = (lo | (hi << 8)) & 0xFFFF;
  }

  _startupDelayCycles() {
    // Mesen: 8 startup cycles before normal instruction fetch.
    for (let i = 0; i < 8; i++) {
      this._startCycle(true);
      this._endCycle(true);
    }
  }

  powerOn() {
    this._initRam();
    this._resetInternalState();

    this.A = 0;
    this.X = 0;
    this.Y = 0;
    this.SP = 0xFD;
    this.P = Flag.Interrupt;

    this.irqMask = 0xFF;

    this._setMasterClockDivider(this._resolveRegion());

    // Mesen starts cycle counter at -1 before startup cycles.
    this.cycleCount = -1;
    this.cycleOffset = 0;
    this.cyclesThisStep = 0;

    this._setResetVector();
    this._startupDelayCycles();
  }

  // Soft reset (NES reset button behavior)
  reset() {
    this._resetInternalState();

    // Soft reset keeps A/X/Y, sets I, and decrements SP by 3.
    this._setFlags(Flag.Interrupt);
    this.SP = (this.SP - 3) & 0xFF;

    this._setMasterClockDivider(this._resolveRegion());

    this._setResetVector();
    this._startupDelayCycles();
  }

  // ===========================================================================
  // IRQ/NMI INTERFACE
  // ===========================================================================

  requestIrq(type: number) {
    const irqType = (type | 0) & 0xFF;
    if (irqType === this.IRQ_NMI || irqType === 1) {
      this.nmiFlag = true;
    } else {
      this.irqFlag = (this.irqFlag | irqType) & 0xFF;
    }
  }

  clearIrq(type: number) {
    const irqType = (type | 0) & 0xFF;
    if (irqType === this.IRQ_NMI || irqType === 1) {
      this.nmiFlag = false;
    } else {
      this.irqFlag = (this.irqFlag & (~irqType)) & 0xFF;
    }
  }

  setNmiFlag() {
    this.nmiFlag = true;
  }

  clearNmiFlag() {
    this.nmiFlag = false;
  }

  setIrqMask(mask: number) {
    this.irqMask = mask & 0xFF;
  }

  setIrqSource(source: number) {
    this.irqFlag = (this.irqFlag | (source & 0xFF)) & 0xFF;
  }

  clearIrqSource(source: number) {
    this.irqFlag = (this.irqFlag & (~source)) & 0xFF;
  }

  hasIrqSource(source: number) {
    return (this.irqFlag & (source & 0xFF)) !== 0;
  }

  // ===========================================================================
  // CYCLE PIPELINE
  // ===========================================================================

  _clockPpuFromCpuCycle() {
    const ppu = this.nes ? this.nes.ppu : null;
    if (!ppu) {
      return;
    }

    if (typeof ppu.clockCpuCycle === "function") {
      ppu.clockCpuCycle();
    } else if (typeof ppu.step === "function") {
      // Legacy fallback
      ppu.step();
      ppu.step();
      ppu.step();
    }
  }

  _clockMapperFromCpuCycle() {
    const mapper = this.nes ? this.nes.mmap : null;
    if (!mapper) {
      return;
    }

    if (typeof mapper.step === "function") {
      mapper.step(1);
    }

    if (typeof mapper.cpuClock === "function") {
      mapper.cpuClock(1);
    }
  }

  _startCycle(_forRead = true) {
    this.cycleCount++;
    this.cycleOffset++;

    this._clockPpuFromCpuCycle();
    this._clockMapperFromCpuCycle();
  }

  _endCycle(_forRead = true) {
    // NMI edge detector (sampled at end of each cycle)
    this.prevNeedNmi = this.needNmi;

    if (!this.prevNmiFlag && this.nmiFlag) {
      this.needNmi = true;
    }
    this.prevNmiFlag = this.nmiFlag;

    // IRQ level detection
    this.prevRunIrq = this.runIrq;
    this.runIrq = ((this.irqFlag & this.irqMask) !== 0) && !this._checkFlag(Flag.Interrupt);
  }

  haltCycles(n: number) {
    this.cyclesToHalt += (n | 0);
  }

  _consumeHaltCycles() {
    while (this.cyclesToHalt > 0) {
      this.cyclesToHalt--;
      this._startCycle(true);
      this._endCycle(true);
    }
  }

  _processPendingDma(_readAddress = 0, _opType = 0) {
    // Mesen handles sprite/DMC DMA interleaving here.
    // In this emulator, DMA uses haltCycles() + direct transfers (PPU/APU side).
  }

  // ===========================================================================
  // BUS ACCESS
  // ===========================================================================

  _rawRead(addr: Address) {
    return this._read(addr & 0xFFFF);
  }

  cpuRead(addr: Address) {
    return this._read(addr & 0xFFFF);
  }

  cpuWrite(addr: Address, value: number) {
    this._write(addr & 0xFFFF, value & 0xFF);
  }

  memoryRead(addr: Address, opType = 0) {
    const effectiveAddr = addr & 0xFFFF;

    this._processPendingDma(effectiveAddr, opType);

    this._startCycle(true);
    const value = this._read(effectiveAddr);
    this._endCycle(true);

    return value & 0xFF;
  }

  memoryWrite(addr: Address, value: Byte, _opType = 0) {
    const effectiveAddr = addr & 0xFFFF;
    const writeValue = value & 0xFF;

    this.writeCycleActive = true;
    this._startCycle(false);
    this._write(effectiveAddr, writeValue);
    this._endCycle(false);
    this.writeCycleActive = false;
  }

  _read(addr: Address) {
    const address = addr & 0xFFFF;
    let value;

    if (address < BusAddress.Ppu) {
      value = this.ram[address & 0x07FF];
      this.dataBus = value & 0xFF;
      this.mem[address] = this.dataBus;
      return this.dataBus;
    }

    if (address < BusAddress.Apu) {
      value = this.nes && this.nes.ppu ? this.nes.ppu.readRegister(address & 0x07) : this.dataBus;
      this.dataBus = (value === undefined || value === null) ? this.dataBus : (value & 0xFF);
      this.mem[address] = this.dataBus;
      return this.dataBus;
    }

    if (address < BusAddress.Cartridge) {
      value = this._readIORegister(address);
      this.dataBus = (value === undefined || value === null) ? this.dataBus : (value & 0xFF);
      this.mem[address] = this.dataBus;
      return this.dataBus;
    }

    if (this.nes && this.nes.mmap && typeof this.nes.mmap.cpuRead === "function") {
      value = this.nes.mmap.cpuRead(address);
      if (value !== undefined && value !== null) {
        this.dataBus = value & 0xFF;
        this.mem[address] = this.dataBus;
        return this.dataBus;
      }
    }

    this.mem[address] = this.dataBus;
    return this.dataBus;
  }

  _write(addr: Address, value: number) {
    const address = addr & 0xFFFF;
    const writeValue = value & 0xFF;

    this.dataBus = writeValue;
    this.mem[address] = writeValue;

    if (address < BusAddress.Ppu) {
      this.ram[address & 0x07FF] = writeValue;
      return;
    }

    if (address < BusAddress.Apu) {
      if (this.nes && this.nes.ppu) {
        this.nes.ppu.writeRegister(address & 0x07, writeValue);
      }
      return;
    }

    if (address < BusAddress.Cartridge) {
      this._writeIORegister(address, writeValue);
      return;
    }

    if (this.nes && this.nes.mmap && typeof this.nes.mmap.cpuWrite === "function") {
      this.nes.mmap.cpuWrite(address, writeValue);
    }
  }

  _readIORegister(addr: Address) {
    const address = addr & 0xFFFF;

    switch (address) {
      case BusAddress.ApuStatus:
        if (this.nes && this.nes.papu && typeof this.nes.papu.readReg === "function") {
          const value = this.nes.papu.readReg(address);
          if (value !== undefined && value !== null) {
            return value & 0xFF;
          }
        }
        return this.dataBus;

      case BusAddress.Controller1: {
        if (this.nes && this.nes.controllers && this.nes.controllers[1]) {
          const value = this.nes.controllers[1].read() & 0xFF;
          this.nes.controllers[1].clock();
          return value;
        }
        return this.dataBus;
      }

      case BusAddress.Controller2: {
        if (this.nes && this.nes.controllers && this.nes.controllers[2]) {
          const value = this.nes.controllers[2].read() & 0xFF;
          this.nes.controllers[2].clock();
          return value;
        }
        return this.dataBus;
      }

      default:
        return this.dataBus;
    }
  }

  _writeIORegister(addr: Address, value: number) {
    const address = addr & 0xFFFF;
    const writeValue = value & 0xFF;

    switch (address) {
      case BusAddress.OamDma:
        this._runSpriteDma(writeValue);
        return;

      case BusAddress.Controller1:
        if (this.nes && this.nes.controllers) {
          this.nes.controllers[1].strobe(writeValue);
          this.nes.controllers[2].strobe(writeValue);
        }
        return;

      default:
        if (this.nes && this.nes.papu && typeof this.nes.papu.writeReg === "function") {
          this.nes.papu.writeReg(address, writeValue);
        }
        return;
    }
  }

  _runSpriteDma(page: number) {
    if (this.nes && this.nes.ppu && typeof this.nes.ppu.doDMA === "function") {
      this.nes.ppu.doDMA(page & 0xFF);
    }
  }

  // ===========================================================================
  // EXECUTION
  // ===========================================================================

  step() {
    const startCycles = this.cycleCount;
    this.cycleOffset = 0;

    this._consumeHaltCycles();
    this._exec();

    this.cyclesThisStep = this.cycleCount - startCycles;
    return this.cyclesThisStep;
  }

  _exec() {
    const opcode: Opcode = this._getOpcode();
    this.instAddrMode = this.addrModeTable[opcode];
    this.operand = this._fetchOperand(this.instAddrMode);

    this.opTable[opcode].call(this);

    if (this.prevRunIrq || this.prevNeedNmi) {
      this._IRQ();
    }
  }

  _IRQ() {
    // PAL does a DMA poll at interrupt sequence start.
    if (this._resolveRegion() === "pal") {
      this._processPendingDma(this.PC, 0);
    }

    this._dummyRead();
    this._dummyRead();
    this._pushWord(this.PC);

    if (this.needNmi) {
      this.needNmi = false;
      this._push((this.P | Flag.Reserved) & 0xFF);
      this._setFlags(Flag.Interrupt);
      this.PC = this._memoryReadWord(Vector.Nmi) & 0xFFFF;
    } else {
      this._push((this.P | Flag.Reserved) & 0xFF);
      this._setFlags(Flag.Interrupt);
      this.PC = this._memoryReadWord(Vector.Irq) & 0xFFFF;
    }
  }

  // ===========================================================================
  // FETCH / DECODE HELPERS
  // ===========================================================================

  _getOpcode(): Opcode {
    const opcode = this.memoryRead(this.PC) & 0xFF;
    this.PC = (this.PC + 1) & 0xFFFF;
    return opcode;
  }

  _dummyRead() {
    this.memoryRead(this.PC);
  }

  _readByte() {
    const value = this.memoryRead(this.PC) & 0xFF;
    this.PC = (this.PC + 1) & 0xFFFF;
    return value;
  }

  _readWord() {
    const lo = this._readByte();
    const hi = this._readByte();
    return ((hi << 8) | lo) & 0xFFFF;
  }

  _memoryReadWord(addr: Address) {
    const lo = this.memoryRead(addr & 0xFFFF) & 0xFF;
    const hi = this.memoryRead((addr + 1) & 0xFFFF) & 0xFF;
    return ((hi << 8) | lo) & 0xFFFF;
  }

  _clearFlags(flags: number) {
    this.P = (this.P & (~flags)) & 0xFF;
  }

  _setFlags(flags: number) {
    this.P = (this.P | flags) & 0xFF;
  }

  _checkFlag(flag: number) {
    return (this.P & flag) === flag;
  }

  _setPS(value: number) {
    // Mesen clears B and R bits when restoring P from stack/state.
    this.P = (value & 0xCF) & 0xFF;
  }

  _setZeroNegativeFlags(value: number) {
    const v = value & 0xFF;
    if (v === 0) {
      this._setFlags(Flag.Zero);
    } else if ((v & 0x80) !== 0) {
      this._setFlags(Flag.Negative);
    }
  }

  private registerValue(value: number): Byte {
    const byte = value & 0xFF;
    this.P = (this.P & ~(Flag.Zero | Flag.Negative)) | (byte & Flag.Negative) | (byte === 0 ? Flag.Zero : 0);
    return byte;
  }

  _setA(value: number) {
    this[Register.A] = this.registerValue(value);
  }

  _setX(value: number) {
    this[Register.X] = this.registerValue(value);
  }

  _setY(value: number) {
    this[Register.Y] = this.registerValue(value);
  }

  _checkPageCrossedSigned(a: number, b: number) {
    return (((a + b) & 0xFF00) !== (a & 0xFF00));
  }

  _checkPageCrossedUnsigned(a: number, b: number) {
    return (((a + (b & 0xFF)) & 0xFF00) !== (a & 0xFF00));
  }

  _push(value: number) {
    this.memoryWrite((this.SP + 0x100) & 0x1FF, value & 0xFF);
    this.SP = (this.SP - 1) & 0xFF;
  }

  _pushWord(value: number) {
    const word = value & 0xFFFF;
    this._push((word >> 8) & 0xFF);
    this._push(word & 0xFF);
  }

  _pop() {
    this.SP = (this.SP + 1) & 0xFF;
    return this.memoryRead((0x100 + this.SP) & 0x1FF) & 0xFF;
  }

  _popWord() {
    const lo = this._pop();
    const hi = this._pop();
    return ((hi << 8) | lo) & 0xFFFF;
  }

  _getOperandValue() {
    if (this.instAddrMode >= AddressMode.Zero) {
      return this.memoryRead(this.operand & 0xFFFF) & 0xFF;
    }
    return this.operand & 0xFF;
  }

  _getIndAddr() {
    return this._readWord();
  }

  _getImmediate() {
    return this._readByte();
  }

  _getZeroAddr() {
    return this._readByte() & 0xFF;
  }

  _getZeroXAddr() {
    const value = this._readByte() & 0xFF;
    this.memoryRead(value, 1);
    return (value + this.X) & 0xFF;
  }

  _getZeroYAddr() {
    const value = this._readByte() & 0xFF;
    this.memoryRead(value, 1);
    return (value + this.Y) & 0xFF;
  }

  _getAbsAddr() {
    return this._readWord();
  }

  _getAbsXAddr(dummyRead = true) {
    const baseAddr = this._readWord();
    const pageCrossed = this._checkPageCrossedUnsigned(baseAddr, this.X);

    if (pageCrossed || dummyRead) {
      this.memoryRead((baseAddr + this.X - (pageCrossed ? 0x100 : 0)) & 0xFFFF, 1);
    }

    return (baseAddr + this.X) & 0xFFFF;
  }

  _getAbsYAddr(dummyRead = true) {
    const baseAddr = this._readWord();
    const pageCrossed = this._checkPageCrossedUnsigned(baseAddr, this.Y);

    if (pageCrossed || dummyRead) {
      this.memoryRead((baseAddr + this.Y - (pageCrossed ? 0x100 : 0)) & 0xFFFF, 1);
    }

    return (baseAddr + this.Y) & 0xFFFF;
  }

  _getInd() {
    const addr = this.operand & 0xFFFF;

    if ((addr & 0xFF) === 0xFF) {
      const lo = this.memoryRead(addr & 0xFFFF) & 0xFF;
      const hi = this.memoryRead((addr - 0xFF) & 0xFFFF) & 0xFF;
      return ((hi << 8) | lo) & 0xFFFF;
    }

    return this._memoryReadWord(addr);
  }

  _getIndXAddr() {
    let zp = this._readByte() & 0xFF;
    this.memoryRead(zp, 1);

    zp = (zp + this.X) & 0xFF;

    if (zp === 0xFF) {
      const lo = this.memoryRead(0x00FF) & 0xFF;
      const hi = this.memoryRead(0x0000) & 0xFF;
      return ((hi << 8) | lo) & 0xFFFF;
    }

    return this._memoryReadWord(zp);
  }

  _getIndYAddr(dummyRead = true) {
    const zp = this._readByte() & 0xFF;

    let addr;
    if (zp === 0xFF) {
      const lo = this.memoryRead(0x00FF) & 0xFF;
      const hi = this.memoryRead(0x0000) & 0xFF;
      addr = ((hi << 8) | lo) & 0xFFFF;
    } else {
      addr = this._memoryReadWord(zp);
    }

    const pageCrossed = this._checkPageCrossedUnsigned(addr, this.Y);
    if (pageCrossed || dummyRead) {
      this.memoryRead((addr + this.Y - (pageCrossed ? 0x100 : 0)) & 0xFFFF, 1);
    }

    return (addr + this.Y) & 0xFFFF;
  }

  _fetchOperand(mode: number) {
    switch (mode) {
      case AddressMode.Acc:
      case AddressMode.Imp:
        this._dummyRead();
        return 0;

      case AddressMode.Imm:
      case AddressMode.Rel:
        return this._getImmediate();

      case AddressMode.Zero:
        return this._getZeroAddr();

      case AddressMode.ZeroX:
        return this._getZeroXAddr();

      case AddressMode.ZeroY:
        return this._getZeroYAddr();

      case AddressMode.Ind:
        return this._getIndAddr();

      case AddressMode.IndX:
        return this._getIndXAddr();

      case AddressMode.IndY:
        return this._getIndYAddr(false);

      case AddressMode.IndYW:
        return this._getIndYAddr(true);

      case AddressMode.Abs:
        return this._getAbsAddr();

      case AddressMode.AbsX:
        return this._getAbsXAddr(false);

      case AddressMode.AbsXW:
        return this._getAbsXAddr(true);

      case AddressMode.AbsY:
        return this._getAbsYAddr(false);

      case AddressMode.AbsYW:
        return this._getAbsYAddr(true);

      case AddressMode.Other:
      case AddressMode.None:
      default:
        return 0;
    }
  }

  // ===========================================================================
  // ALU / COMMON INSTRUCTION HELPERS
  // ===========================================================================

  AND() {
    this._setA(this.A & this._getOperandValue());
  }

  EOR() {
    this._setA(this.A ^ this._getOperandValue());
  }

  ORA() {
    this._setA(this.A | this._getOperandValue());
  }

  _ADD(value: number) {
    const operand = value & 0xFF;
    const result = this.A + operand + (this._checkFlag(Flag.Carry) ? 1 : 0);

    this._clearFlags(Flag.Carry | Flag.Negative | Flag.Overflow | Flag.Zero);
    this._setZeroNegativeFlags(result & 0xFF);

    if ((~(this.A ^ operand) & (this.A ^ result) & 0x80) !== 0) {
      this._setFlags(Flag.Overflow);
    }

    if (result > 0xFF) {
      this._setFlags(Flag.Carry);
    }

    this._setA(result & 0xFF);
  }

  ADC() {
    this._ADD(this._getOperandValue());
  }

  SBC() {
    this._ADD((this._getOperandValue() ^ 0xFF) & 0xFF);
  }

  _CMP(reg: number, value: number) {
    const r = reg & 0xFF;
    const v = value & 0xFF;

    this._clearFlags(Flag.Carry | Flag.Negative | Flag.Zero);

    const result = (r - v) & 0x1FF;

    if (r >= v) {
      this._setFlags(Flag.Carry);
    }

    if (r === v) {
      this._setFlags(Flag.Zero);
    }

    if ((result & 0x80) !== 0) {
      this._setFlags(Flag.Negative);
    }
  }

  CPA() {
    this._CMP(this.A, this._getOperandValue());
  }

  CPX() {
    this._CMP(this.X, this._getOperandValue());
  }

  CPY() {
    this._CMP(this.Y, this._getOperandValue());
  }

  INC() {
    const addr = this.operand & 0xFFFF;
    this._clearFlags(Flag.Negative | Flag.Zero);

    let value = this.memoryRead(addr) & 0xFF;
    this.memoryWrite(addr, value, 2);

    value = (value + 1) & 0xFF;
    this._setZeroNegativeFlags(value);
    this.memoryWrite(addr, value);
  }

  DEC() {
    const addr = this.operand & 0xFFFF;
    this._clearFlags(Flag.Negative | Flag.Zero);

    let value = this.memoryRead(addr) & 0xFF;
    this.memoryWrite(addr, value, 2);

    value = (value - 1) & 0xFF;
    this._setZeroNegativeFlags(value);
    this.memoryWrite(addr, value);
  }

  _ASL(value: number) {
    const v = value & 0xFF;

    this._clearFlags(Flag.Carry | Flag.Negative | Flag.Zero);
    if ((v & 0x80) !== 0) {
      this._setFlags(Flag.Carry);
    }

    const result = (v << 1) & 0xFF;
    this._setZeroNegativeFlags(result);
    return result;
  }

  _LSR(value: number) {
    const v = value & 0xFF;

    this._clearFlags(Flag.Carry | Flag.Negative | Flag.Zero);
    if ((v & 0x01) !== 0) {
      this._setFlags(Flag.Carry);
    }

    const result = (v >> 1) & 0xFF;
    this._setZeroNegativeFlags(result);
    return result;
  }

  _ROL(value: number) {
    const v = value & 0xFF;
    const carry = this._checkFlag(Flag.Carry);

    this._clearFlags(Flag.Carry | Flag.Negative | Flag.Zero);
    if ((v & 0x80) !== 0) {
      this._setFlags(Flag.Carry);
    }

    const result = ((v << 1) | (carry ? 1 : 0)) & 0xFF;
    this._setZeroNegativeFlags(result);
    return result;
  }

  _ROR(value: number) {
    const v = value & 0xFF;
    const carry = this._checkFlag(Flag.Carry);

    this._clearFlags(Flag.Carry | Flag.Negative | Flag.Zero);
    if ((v & 0x01) !== 0) {
      this._setFlags(Flag.Carry);
    }

    const result = ((v >> 1) | (carry ? 0x80 : 0x00)) & 0xFF;
    this._setZeroNegativeFlags(result);
    return result;
  }

  _ASLAddr() {
    const addr = this.operand & 0xFFFF;
    const value = this.memoryRead(addr) & 0xFF;
    this.memoryWrite(addr, value, 2);
    this.memoryWrite(addr, this._ASL(value));
  }

  _LSRAddr() {
    const addr = this.operand & 0xFFFF;
    const value = this.memoryRead(addr) & 0xFF;
    this.memoryWrite(addr, value, 2);
    this.memoryWrite(addr, this._LSR(value));
  }

  _ROLAddr() {
    const addr = this.operand & 0xFFFF;
    const value = this.memoryRead(addr) & 0xFF;
    this.memoryWrite(addr, value, 2);
    this.memoryWrite(addr, this._ROL(value));
  }

  _RORAddr() {
    const addr = this.operand & 0xFFFF;
    const value = this.memoryRead(addr) & 0xFF;
    this.memoryWrite(addr, value, 2);
    this.memoryWrite(addr, this._ROR(value));
  }

  _JMP(addr: Address) {
    this.PC = addr & 0xFFFF;
  }

  _branchRelative(shouldBranch: boolean) {
    const offset = (this.operand << 24) >> 24;

    if (shouldBranch) {
      // Mesen quirk: branch can delay pending IRQ by one instruction.
      if (this.runIrq && !this.prevRunIrq) {
        this.runIrq = false;
      }

      this._dummyRead();

      if (this._checkPageCrossedSigned(this.PC, offset)) {
        this._dummyRead();
      }

      this.PC = (this.PC + offset) & 0xFFFF;
    }
  }

  BIT() {
    const value = this._getOperandValue();

    this._clearFlags(Flag.Zero | Flag.Overflow | Flag.Negative);
    if ((this.A & value) === 0) {
      this._setFlags(Flag.Zero);
    }
    if ((value & 0x40) !== 0) {
      this._setFlags(Flag.Overflow);
    }
    if ((value & 0x80) !== 0) {
      this._setFlags(Flag.Negative);
    }
  }

  // ===========================================================================
  // OFFICIAL OPCODES
  // ===========================================================================

  LDA() { this._setA(this._getOperandValue()); }
  LDX() { this._setX(this._getOperandValue()); }
  LDY() { this._setY(this._getOperandValue()); }

  STA() { this.memoryWrite(this.operand & 0xFFFF, this.A); }
  STX() { this.memoryWrite(this.operand & 0xFFFF, this.X); }
  STY() { this.memoryWrite(this.operand & 0xFFFF, this.Y); }

  TAX() { this._setX(this.A); }
  TAY() { this._setY(this.A); }
  TSX() { this._setX(this.SP); }
  TXA() { this._setA(this.X); }
  TXS() { this.SP = this.X & 0xFF; }
  TYA() { this._setA(this.Y); }

  PHA() { this._push(this.A); }

  PHP() {
    this._push((this.P | Flag.Break | Flag.Reserved) & 0xFF);
  }

  PLA() {
    this._dummyRead();
    this._setA(this._pop());
  }

  PLP() {
    this._dummyRead();
    this._setPS(this._pop());
  }

  INX() { this._setX((this.X + 1) & 0xFF); }
  INY() { this._setY((this.Y + 1) & 0xFF); }

  DEX() { this._setX((this.X - 1) & 0xFF); }
  DEY() { this._setY((this.Y - 1) & 0xFF); }

  ASL_Acc() { this._setA(this._ASL(this.A)); }
  ASL_Memory() { this._ASLAddr(); }

  LSR_Acc() { this._setA(this._LSR(this.A)); }
  LSR_Memory() { this._LSRAddr(); }

  ROL_Acc() { this._setA(this._ROL(this.A)); }
  ROL_Memory() { this._ROLAddr(); }

  ROR_Acc() { this._setA(this._ROR(this.A)); }
  ROR_Memory() { this._RORAddr(); }

  JMP_Abs() { this._JMP(this.operand & 0xFFFF); }
  JMP_Ind() { this._JMP(this._getInd()); }

  JSR() {
    const lo = this._readByte();
    this._dummyRead();
    this._pushWord(this.PC);
    const addr = ((this._readByte() << 8) | lo) & 0xFFFF;
    this._JMP(addr);
  }

  RTS() {
    this._dummyRead();
    const addr = this._popWord();
    this._dummyRead();
    this.PC = (addr + 1) & 0xFFFF;
  }

  BCC() { this._branchRelative(!this._checkFlag(Flag.Carry)); }
  BCS() { this._branchRelative(this._checkFlag(Flag.Carry)); }
  BEQ() { this._branchRelative(this._checkFlag(Flag.Zero)); }
  BMI() { this._branchRelative(this._checkFlag(Flag.Negative)); }
  BNE() { this._branchRelative(!this._checkFlag(Flag.Zero)); }
  BPL() { this._branchRelative(!this._checkFlag(Flag.Negative)); }
  BVC() { this._branchRelative(!this._checkFlag(Flag.Overflow)); }
  BVS() { this._branchRelative(this._checkFlag(Flag.Overflow)); }

  CLC() { this._clearFlags(Flag.Carry); }
  CLD() { this._clearFlags(Flag.Decimal); }
  CLI() { this._clearFlags(Flag.Interrupt); }
  CLV() { this._clearFlags(Flag.Overflow); }
  SEC() { this._setFlags(Flag.Carry); }
  SED() { this._setFlags(Flag.Decimal); }
  SEI() { this._setFlags(Flag.Interrupt); }

  BRK() {
    this._pushWord((this.PC + 1) & 0xFFFF);

    const flags = (this.P | Flag.Break | Flag.Reserved) & 0xFF;

    if (this.needNmi) {
      this.needNmi = false;
      this._push(flags);
      this._setFlags(Flag.Interrupt);
      this.PC = this._memoryReadWord(Vector.Nmi) & 0xFFFF;
    } else {
      this._push(flags);
      this._setFlags(Flag.Interrupt);
      this.PC = this._memoryReadWord(Vector.Irq) & 0xFFFF;
    }

    // Ensure interrupt handler runs at least one instruction before next NMI.
    this.prevNeedNmi = false;
  }

  RTI() {
    this._dummyRead();
    this._setPS(this._pop());
    this.PC = this._popWord() & 0xFFFF;
  }

  NOP() {
    // Consume operand/read cycles for NOP variants.
    this._getOperandValue();
  }

  // ===========================================================================
  // UNOFFICIAL OPCODES (Mesen baseline)
  // ===========================================================================

  SLO() {
    const value = this._getOperandValue();
    this.memoryWrite(this.operand & 0xFFFF, value, 2);
    const shifted = this._ASL(value);
    this._setA(this.A | shifted);
    this.memoryWrite(this.operand & 0xFFFF, shifted);
  }

  SRE() {
    const value = this._getOperandValue();
    this.memoryWrite(this.operand & 0xFFFF, value, 2);
    const shifted = this._LSR(value);
    this._setA(this.A ^ shifted);
    this.memoryWrite(this.operand & 0xFFFF, shifted);
  }

  RLA() {
    const value = this._getOperandValue();
    this.memoryWrite(this.operand & 0xFFFF, value, 2);
    const shifted = this._ROL(value);
    this._setA(this.A & shifted);
    this.memoryWrite(this.operand & 0xFFFF, shifted);
  }

  RRA() {
    const value = this._getOperandValue();
    this.memoryWrite(this.operand & 0xFFFF, value, 2);
    const shifted = this._ROR(value);
    this._ADD(shifted);
    this.memoryWrite(this.operand & 0xFFFF, shifted);
  }

  SAX() {
    this.memoryWrite(this.operand & 0xFFFF, this.A & this.X);
  }

  LAX() {
    const value = this._getOperandValue();
    this._setX(value);
    this._setA(value);
  }

  DCP() {
    let value = this._getOperandValue();
    this.memoryWrite(this.operand & 0xFFFF, value, 2);
    value = (value - 1) & 0xFF;
    this._CMP(this.A, value);
    this.memoryWrite(this.operand & 0xFFFF, value);
  }

  ISB() {
    let value = this._getOperandValue();
    this.memoryWrite(this.operand & 0xFFFF, value, 2);
    value = (value + 1) & 0xFF;
    this._ADD(value ^ 0xFF);
    this.memoryWrite(this.operand & 0xFFFF, value);
  }

  AAC() {
    this._setA(this.A & this._getOperandValue());

    this._clearFlags(Flag.Carry);
    if (this._checkFlag(Flag.Negative)) {
      this._setFlags(Flag.Carry);
    }
  }

  ASR() {
    this._clearFlags(Flag.Carry);
    this._setA(this.A & this._getOperandValue());
    if ((this.A & 0x01) !== 0) {
      this._setFlags(Flag.Carry);
    }
    this._setA((this.A >> 1) & 0xFF);
  }

  ARR() {
    this._setA((((this.A & this._getOperandValue()) >> 1) | (this._checkFlag(Flag.Carry) ? 0x80 : 0x00)) & 0xFF);
    this._clearFlags(Flag.Carry | Flag.Overflow);

    if ((this.A & 0x40) !== 0) {
      this._setFlags(Flag.Carry);
    }

    if (((this._checkFlag(Flag.Carry) ? 1 : 0) ^ ((this.A >> 5) & 0x01)) !== 0) {
      this._setFlags(Flag.Overflow);
    }
  }

  ATX() {
    const value = this._getOperandValue();
    this._setA(value);
    this._setX(this.A);
    this._setA(this.A);
  }

  AXS() {
    const opValue = this._getOperandValue();
    const value = ((this.A & this.X) - opValue) & 0xFF;

    this._clearFlags(Flag.Carry);
    if ((this.A & this.X) >= opValue) {
      this._setFlags(Flag.Carry);
    }

    this._setX(value);
  }

  _SyaSxaAxa(baseAddr: number, indexReg: number, valueReg: number) {
    const base = baseAddr & 0xFFFF;
    const index = indexReg & 0xFF;
    const value = valueReg & 0xFF;

    const pageCrossed = this._checkPageCrossedUnsigned(base, index);

    const startCycle = this.cycleCount;
    this.memoryRead((base + index - (pageCrossed ? 0x100 : 0)) & 0xFFFF, 1);
    const hadDma = (this.cycleCount - startCycle) > 1;

    const operand = (base + index) & 0xFFFF;

    let addrHigh = (operand >> 8) & 0xFF;
    const addrLow = operand & 0xFF;

    if (pageCrossed) {
      addrHigh &= value;
    }

    const writeValue = hadDma ? value : (value & (((base >> 8) + 1) & 0xFF));
    this.memoryWrite(((addrHigh << 8) | addrLow) & 0xFFFF, writeValue & 0xFF);
  }

  SHY() {
    this._SyaSxaAxa(this._readWord(), this.X, this.Y);
  }

  SHX() {
    this._SyaSxaAxa(this._readWord(), this.Y, this.X);
  }

  SHAA() {
    this._SyaSxaAxa(this._readWord(), this.Y, this.X & this.A);
  }

  SHAZ() {
    const zp = this._readByte() & 0xFF;

    let baseAddr;
    if (zp === 0xFF) {
      const lo = this.memoryRead(0x00FF) & 0xFF;
      const hi = this.memoryRead(0x0000) & 0xFF;
      baseAddr = ((hi << 8) | lo) & 0xFFFF;
    } else {
      baseAddr = this._memoryReadWord(zp);
    }

    this._SyaSxaAxa(baseAddr, this.Y, this.X & this.A);
  }

  TAS() {
    this.SHAA();
    this.SP = (this.X & this.A) & 0xFF;
  }

  HLT() {
    // Freeze by re-executing current opcode forever.
    this.PC = (this.PC - 1) & 0xFFFF;

    // Block interrupt entry while halted.
    this.prevRunIrq = false;
    this.prevNeedNmi = false;
  }

  ANE() {
    const imm = this._getOperandValue();
    this._setA(((this.A | 0xEE) & this.X & imm) & 0xFF);
  }

  LAS() {
    const value = this._getOperandValue();
    this._setA(value & this.SP);
    this._setX(this.A);
    this.SP = this.A & 0xFF;
  }

  // ===========================================================================
  // SAVE STATE
  // ===========================================================================

  toJSON() {
    return {
      stateVersion: 3,

      ram: Array.from(this.ram),
      mem: Array.from(this.mem),

      A: this.A,
      X: this.X,
      Y: this.Y,
      SP: this.SP,
      P: this.P,
      PC: this.PC,

      dataBus: this.dataBus,

      nmiFlag: this.nmiFlag,
      irqFlag: this.irqFlag,
      irqMask: this.irqMask,

      prevRunIrq: this.prevRunIrq,
      runIrq: this.runIrq,
      prevNmiFlag: this.prevNmiFlag,
      prevNeedNmi: this.prevNeedNmi,
      needNmi: this.needNmi,

      cycleCount: this.cycleCount,
      cycleOffset: this.cycleOffset,
      cyclesThisStep: this.cyclesThisStep,
      cyclesToHalt: this.cyclesToHalt,

      cpuWrite: this.writeCycleActive,
      instAddrMode: this.instAddrMode,
      operand: this.operand,

      startClockCount: this.startClockCount,
      endClockCount: this.endClockCount,
      ppuOffset: this.ppuOffset,
    };
  }

  fromJSON(s: ReturnType<CPU["toJSON"]>) {
    if (!s || s.stateVersion !== 3) {
      throw new Error(`CPU save state version not supported (got v${s?.stateVersion}, expected v3)`);
    }

    this.ram = new Uint8Array(s.ram || this.ram);

    if (s.mem) {
      this.mem = new Uint8Array(s.mem);
    } else {
      this.mem = new Uint8Array(0x10000);
      for (let i = 0; i < 0x0800; i++) {
        this.mem[i] = this.ram[i];
      }
    }

    this.A = (s.A ?? this.A) & 0xFF;
    this.X = (s.X ?? this.X) & 0xFF;
    this.Y = (s.Y ?? this.Y) & 0xFF;
    this.SP = (s.SP ?? this.SP) & 0xFF;
    this.PC = (s.PC ?? this.PC) & 0xFFFF;
    this._setPS((s.P ?? this.P) & 0xFF);

    this.dataBus = (s.dataBus ?? this.dataBus) & 0xFF;

    this.nmiFlag = !!(s.nmiFlag ?? this.nmiFlag);
    this.irqFlag = (s.irqFlag ?? this.irqFlag) & 0xFF;
    this.irqMask = (s.irqMask ?? this.irqMask) & 0xFF;

    this.prevRunIrq = !!(s.prevRunIrq ?? this.prevRunIrq);
    this.runIrq = !!(s.runIrq ?? this.runIrq);
    this.prevNmiFlag = !!(s.prevNmiFlag ?? this.prevNmiFlag);
    this.prevNeedNmi = !!(s.prevNeedNmi ?? this.prevNeedNmi);
    this.needNmi = !!(s.needNmi ?? this.needNmi);

    this.cycleCount = s.cycleCount ?? this.cycleCount;
    this.cycleOffset = s.cycleOffset ?? 0;
    this.cyclesThisStep = s.cyclesThisStep ?? 0;
    this.cyclesToHalt = s.cyclesToHalt ?? 0;

    this.writeCycleActive = !!(s.cpuWrite ?? false);
    this.instAddrMode = s.instAddrMode ?? AddressMode.None;
    this.operand = s.operand ?? 0;

    this.startClockCount = s.startClockCount ?? this.startClockCount;
    this.endClockCount = s.endClockCount ?? this.endClockCount;
    this.ppuOffset = s.ppuOffset ?? this.ppuOffset;

    this._setMasterClockDivider(this._resolveRegion());
  }
}

// Both tables are indexed by the full byte fetched from the CPU bus.
const op = CPU.prototype;
const OPCODES = Object.freeze(([
  [op.BRK, op.ORA, op.HLT, op.SLO, op.NOP, op.ORA, op.ASL_Memory, op.SLO, op.PHP, op.ORA, op.ASL_Acc, op.AAC, op.NOP, op.ORA, op.ASL_Memory, op.SLO],
  [op.BPL, op.ORA, op.HLT, op.SLO, op.NOP, op.ORA, op.ASL_Memory, op.SLO, op.CLC, op.ORA, op.NOP, op.SLO, op.NOP, op.ORA, op.ASL_Memory, op.SLO],
  [op.JSR, op.AND, op.HLT, op.RLA, op.BIT, op.AND, op.ROL_Memory, op.RLA, op.PLP, op.AND, op.ROL_Acc, op.AAC, op.BIT, op.AND, op.ROL_Memory, op.RLA],
  [op.BMI, op.AND, op.HLT, op.RLA, op.NOP, op.AND, op.ROL_Memory, op.RLA, op.SEC, op.AND, op.NOP, op.RLA, op.NOP, op.AND, op.ROL_Memory, op.RLA],
  [op.RTI, op.EOR, op.HLT, op.SRE, op.NOP, op.EOR, op.LSR_Memory, op.SRE, op.PHA, op.EOR, op.LSR_Acc, op.ASR, op.JMP_Abs, op.EOR, op.LSR_Memory, op.SRE],
  [op.BVC, op.EOR, op.HLT, op.SRE, op.NOP, op.EOR, op.LSR_Memory, op.SRE, op.CLI, op.EOR, op.NOP, op.SRE, op.NOP, op.EOR, op.LSR_Memory, op.SRE],
  [op.RTS, op.ADC, op.HLT, op.RRA, op.NOP, op.ADC, op.ROR_Memory, op.RRA, op.PLA, op.ADC, op.ROR_Acc, op.ARR, op.JMP_Ind, op.ADC, op.ROR_Memory, op.RRA],
  [op.BVS, op.ADC, op.HLT, op.RRA, op.NOP, op.ADC, op.ROR_Memory, op.RRA, op.SEI, op.ADC, op.NOP, op.RRA, op.NOP, op.ADC, op.ROR_Memory, op.RRA],
  [op.NOP, op.STA, op.NOP, op.SAX, op.STY, op.STA, op.STX, op.SAX, op.DEY, op.NOP, op.TXA, op.ANE, op.STY, op.STA, op.STX, op.SAX],
  [op.BCC, op.STA, op.HLT, op.SHAZ, op.STY, op.STA, op.STX, op.SAX, op.TYA, op.STA, op.TXS, op.TAS, op.SHY, op.STA, op.SHX, op.SHAA],
  [op.LDY, op.LDA, op.LDX, op.LAX, op.LDY, op.LDA, op.LDX, op.LAX, op.TAY, op.LDA, op.TAX, op.ATX, op.LDY, op.LDA, op.LDX, op.LAX],
  [op.BCS, op.LDA, op.HLT, op.LAX, op.LDY, op.LDA, op.LDX, op.LAX, op.CLV, op.LDA, op.TSX, op.LAS, op.LDY, op.LDA, op.LDX, op.LAX],
  [op.CPY, op.CPA, op.NOP, op.DCP, op.CPY, op.CPA, op.DEC, op.DCP, op.INY, op.CPA, op.DEX, op.AXS, op.CPY, op.CPA, op.DEC, op.DCP],
  [op.BNE, op.CPA, op.HLT, op.DCP, op.NOP, op.CPA, op.DEC, op.DCP, op.CLD, op.CPA, op.NOP, op.DCP, op.NOP, op.CPA, op.DEC, op.DCP],
  [op.CPX, op.SBC, op.NOP, op.ISB, op.CPX, op.SBC, op.INC, op.ISB, op.INX, op.SBC, op.NOP, op.SBC, op.CPX, op.SBC, op.INC, op.ISB],
  [op.BEQ, op.SBC, op.HLT, op.ISB, op.NOP, op.SBC, op.INC, op.ISB, op.SED, op.SBC, op.NOP, op.ISB, op.NOP, op.SBC, op.INC, op.ISB],
] satisfies Row<Row<OpcodeHandler>>).flat());

const ADDRESS_MODES = new Uint8Array(([
  [AddressMode.Imp, AddressMode.IndX, AddressMode.None, AddressMode.IndX, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Imp, AddressMode.Imm, AddressMode.Acc, AddressMode.Imm, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs],
  [AddressMode.Rel, AddressMode.IndY, AddressMode.None, AddressMode.IndYW, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.Imp, AddressMode.AbsY, AddressMode.Imp, AddressMode.AbsYW, AddressMode.AbsX, AddressMode.AbsX, AddressMode.AbsXW, AddressMode.AbsXW],
  [AddressMode.Other, AddressMode.IndX, AddressMode.None, AddressMode.IndX, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Imp, AddressMode.Imm, AddressMode.Acc, AddressMode.Imm, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs],
  [AddressMode.Rel, AddressMode.IndY, AddressMode.None, AddressMode.IndYW, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.Imp, AddressMode.AbsY, AddressMode.Imp, AddressMode.AbsYW, AddressMode.AbsX, AddressMode.AbsX, AddressMode.AbsXW, AddressMode.AbsXW],
  [AddressMode.Imp, AddressMode.IndX, AddressMode.None, AddressMode.IndX, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Imp, AddressMode.Imm, AddressMode.Acc, AddressMode.Imm, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs],
  [AddressMode.Rel, AddressMode.IndY, AddressMode.None, AddressMode.IndYW, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.Imp, AddressMode.AbsY, AddressMode.Imp, AddressMode.AbsYW, AddressMode.AbsX, AddressMode.AbsX, AddressMode.AbsXW, AddressMode.AbsXW],
  [AddressMode.Imp, AddressMode.IndX, AddressMode.None, AddressMode.IndX, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Imp, AddressMode.Imm, AddressMode.Acc, AddressMode.Imm, AddressMode.Ind, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs],
  [AddressMode.Rel, AddressMode.IndY, AddressMode.None, AddressMode.IndYW, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.Imp, AddressMode.AbsY, AddressMode.Imp, AddressMode.AbsYW, AddressMode.AbsX, AddressMode.AbsX, AddressMode.AbsXW, AddressMode.AbsXW],
  [AddressMode.Imm, AddressMode.IndX, AddressMode.Imm, AddressMode.IndX, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Imp, AddressMode.Imm, AddressMode.Imp, AddressMode.Imm, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs],
  [AddressMode.Rel, AddressMode.IndYW, AddressMode.None, AddressMode.Other, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.ZeroY, AddressMode.ZeroY, AddressMode.Imp, AddressMode.AbsYW, AddressMode.Imp, AddressMode.Other, AddressMode.Other, AddressMode.AbsXW, AddressMode.Other, AddressMode.Other],
  [AddressMode.Imm, AddressMode.IndX, AddressMode.Imm, AddressMode.IndX, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Imp, AddressMode.Imm, AddressMode.Imp, AddressMode.Imm, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs],
  [AddressMode.Rel, AddressMode.IndY, AddressMode.None, AddressMode.IndY, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.ZeroY, AddressMode.ZeroY, AddressMode.Imp, AddressMode.AbsY, AddressMode.Imp, AddressMode.AbsY, AddressMode.AbsX, AddressMode.AbsX, AddressMode.AbsY, AddressMode.AbsY],
  [AddressMode.Imm, AddressMode.IndX, AddressMode.Imm, AddressMode.IndX, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Imp, AddressMode.Imm, AddressMode.Imp, AddressMode.Imm, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs],
  [AddressMode.Rel, AddressMode.IndY, AddressMode.None, AddressMode.IndYW, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.Imp, AddressMode.AbsY, AddressMode.Imp, AddressMode.AbsYW, AddressMode.AbsX, AddressMode.AbsX, AddressMode.AbsXW, AddressMode.AbsXW],
  [AddressMode.Imm, AddressMode.IndX, AddressMode.Imm, AddressMode.IndX, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Zero, AddressMode.Imp, AddressMode.Imm, AddressMode.Imp, AddressMode.Imm, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs, AddressMode.Abs],
  [AddressMode.Rel, AddressMode.IndY, AddressMode.None, AddressMode.IndYW, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.ZeroX, AddressMode.Imp, AddressMode.AbsY, AddressMode.Imp, AddressMode.AbsYW, AddressMode.AbsX, AddressMode.AbsX, AddressMode.AbsXW, AddressMode.AbsXW],
] satisfies Row<Row<AddressMode>>).flat());
