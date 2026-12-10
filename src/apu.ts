import type { NES } from "./nes.js";

import { toJSON, fromJSON } from "./utils.js";

interface ExpansionAudio {
  clock?(cycles: number): void;
  getSample(): number;
}

type ChannelName = "square1" | "square2" | "triangle" | "noise" | "dmc" | "expansion";

const CPU_FREQ_NTSC = 1789772.5;

const DUTY_TABLE = [
  [0, 0, 0, 0, 0, 0, 0, 1],
  [0, 0, 0, 0, 0, 0, 1, 1],
  [0, 0, 0, 0, 1, 1, 1, 1],
  [1, 1, 1, 1, 1, 1, 0, 0],
];

const TRI_SEQUENCE = [
  15, 14, 13, 12, 11, 10, 9, 8,
  7, 6, 5, 4, 3, 2, 1, 0,
  0, 1, 2, 3, 4, 5, 6, 7,
  8, 9, 10, 11, 12, 13, 14, 15,
];

const LENGTH_TABLE = [
  0x0a, 0xfe, 0x14, 0x02, 0x28, 0x04, 0x50, 0x06,
  0xa0, 0x08, 0x3c, 0x0a, 0x0e, 0x0c, 0x1a, 0x0e,
  0x0c, 0x10, 0x18, 0x12, 0x30, 0x14, 0x60, 0x16,
  0xc0, 0x18, 0x48, 0x1a, 0x10, 0x1c, 0x20, 0x1e,
];

const NOISE_PERIOD_NTSC = [
  4, 8, 16, 32, 64, 96, 128, 160,
  202, 254, 380, 508, 762, 1016, 2034, 4068,
];

const DMC_PERIOD_NTSC = [
  428, 380, 340, 320, 286, 254, 226, 214,
  190, 160, 142, 128, 106, 84, 72, 54,
];

const FRAME_COUNTER_STEPS_NTSC = {
  4: [
    { cycles: 7457, quarter: true, half: false, irq: false },
    { cycles: 14913, quarter: true, half: true, irq: false },
    { cycles: 22371, quarter: true, half: false, irq: false },
    { cycles: 29829, quarter: true, half: true, irq: true },
  ],
  5: [
    { cycles: 7457, quarter: true, half: false, irq: false },
    { cycles: 14913, quarter: true, half: true, irq: false },
    { cycles: 22371, quarter: true, half: false, irq: false },
    { cycles: 29829, quarter: false, half: false, irq: false },
    { cycles: 37281, quarter: true, half: true, irq: false },
  ],
};

class ApuLengthCounter {
  readonly JSON_PROPERTIES;
  channelName: string;
  declare enabled: boolean;
  declare halt: boolean;
  declare counter: number;
  declare newHaltValue: boolean;
  declare reloadValue: number;
  declare previousValue: number;

  constructor(channelName: string) {
    this.channelName = channelName;
    this.JSON_PROPERTIES = [
      "enabled",
      "halt",
      "counter",
      "reloadValue",
      "previousValue",
      "newHaltValue",
    ] as const;
    this.reset(false);
  }

  reset(softReset: boolean) {
    if (softReset) {
      this.enabled = false;
      if (this.channelName !== "triangle") {
        this.halt = false;
        this.counter = 0;
        this.newHaltValue = false;
        this.reloadValue = 0;
        this.previousValue = 0;
      }
      return;
    }

    this.enabled = false;
    this.halt = false;
    this.counter = 0;
    this.newHaltValue = false;
    this.reloadValue = 0;
    this.previousValue = 0;
  }

  initialize(haltFlag: boolean) {
    this.newHaltValue = !!haltFlag;
  }

  load(index: number) {
    if (!this.enabled) return;
    this.reloadValue = LENGTH_TABLE[index & 0x1f];
    this.previousValue = this.counter;
  }

  reload() {
    if (this.reloadValue) {
      if (this.counter === this.previousValue) {
        this.counter = this.reloadValue;
      }
      this.reloadValue = 0;
    }
    this.halt = this.newHaltValue;
  }

  tick() {
    if (this.counter > 0 && !this.halt) {
      this.counter--;
    }
  }

  setEnabled(enabled: boolean) {
    if (!enabled) {
      this.counter = 0;
    }
    this.enabled = !!enabled;
  }

  getStatus() {
    return this.counter > 0;
  }

  toJSON() {
    return toJSON<ApuLengthCounter>(this);
  }

  fromJSON(state: ReturnType<ApuLengthCounter["toJSON"]>) {
    if (!state) return;
    fromJSON<ApuLengthCounter>(this, state);
  }
}

class ApuEnvelope {
  readonly JSON_PROPERTIES;
  lengthCounter: ApuLengthCounter;
  declare constantVolume: boolean;
  declare volume: number;
  declare startFlag: boolean;
  declare divider: number;
  declare decayCounter: number;

  constructor(channelName: string) {
    this.lengthCounter = new ApuLengthCounter(channelName);
    this.JSON_PROPERTIES = [
      "constantVolume",
      "volume",
      "startFlag",
      "divider",
      "decayCounter",
    ] as const;
    this.reset(false);
  }

  reset(softReset: boolean) {
    this.lengthCounter.reset(softReset);
    this.constantVolume = false;
    this.volume = 0;
    this.startFlag = false;
    this.divider = 0;
    this.decayCounter = 0;
  }

  initialize(value: number) {
    this.lengthCounter.initialize((value & 0x20) !== 0);
    this.constantVolume = (value & 0x10) !== 0;
    this.volume = value & 0x0f;
  }

  resetEnvelope() {
    this.startFlag = true;
  }

  clock() {
    if (!this.startFlag) {
      this.divider--;
      if (this.divider < 0) {
        this.divider = this.volume;
        if (this.decayCounter > 0) {
          this.decayCounter--;
        } else if (this.lengthCounter.halt) {
          this.decayCounter = 15;
        }
      }
    } else {
      this.startFlag = false;
      this.decayCounter = 15;
      this.divider = this.volume;
    }
  }

  getVolume() {
    if (!this.lengthCounter.getStatus()) return 0;
    return this.constantVolume ? this.volume : this.decayCounter;
  }

  toJSON() {
    return { ...toJSON<ApuEnvelope>(this), lengthCounter: this.lengthCounter.toJSON() };
  }

  fromJSON(state: ReturnType<ApuEnvelope["toJSON"]>) {
    if (!state) return;
    fromJSON<ApuEnvelope>(this, state);
    if (state.lengthCounter) {
      this.lengthCounter.fromJSON(state.lengthCounter);
    }
  }
}

class SquareChannel {
  readonly JSON_PROPERTIES;
  channelName: string;
  isChannel1: boolean;
  envelope: ApuEnvelope;
  declare duty: number;
  declare dutyPos: number;
  declare period: number;
  declare timer: number;
  declare sweepEnabled: boolean;
  declare sweepPeriod: number;
  declare sweepNegate: boolean;
  declare sweepShift: number;
  declare sweepReload: boolean;
  declare sweepDivider: number;
  declare sweepTarget: number;
  declare output: number;

  constructor(channelName: string, isChannel1: boolean) {
    this.channelName = channelName;
    this.isChannel1 = isChannel1;
    this.envelope = new ApuEnvelope(channelName);
    this.JSON_PROPERTIES = [
      "duty",
      "dutyPos",
      "period",
      "timer",
      "sweepEnabled",
      "sweepPeriod",
      "sweepNegate",
      "sweepShift",
      "sweepReload",
      "sweepDivider",
      "sweepTarget",
      "output",
    ] as const;
    this.reset(false);
  }

  reset(softReset: boolean) {
    this.envelope.reset(softReset);
    this.duty = 0;
    this.dutyPos = 0;
    this.period = 0;
    this.timer = 0;
    this.sweepEnabled = false;
    this.sweepPeriod = 0;
    this.sweepNegate = false;
    this.sweepShift = 0;
    this.sweepReload = false;
    this.sweepDivider = 0;
    this.sweepTarget = 0;
    this.output = 0;
    this.updateSweepTarget();
  }

  setEnabled(enabled: boolean) {
    this.envelope.lengthCounter.setEnabled(enabled);
    this.updateOutput();
  }

  setPeriod(newPeriod: number) {
    this.period = newPeriod & 0x7ff;
    this.updateSweepTarget();
  }

  updateSweepTarget() {
    const shiftResult = this.sweepShift > 0 ? (this.period >> this.sweepShift) : 0;
    if (this.sweepNegate) {
      this.sweepTarget = this.period - shiftResult - (this.isChannel1 ? 1 : 0);
    } else {
      this.sweepTarget = this.period + shiftResult;
    }
  }

  isMuted() {
    return this.period < 8 || (!this.sweepNegate && this.sweepTarget > 0x7ff);
  }

  updateOutput() {
    if (this.isMuted()) {
      this.output = 0;
    } else {
      this.output = DUTY_TABLE[this.duty][this.dutyPos] * this.envelope.getVolume();
    }
  }

  clockTimer() {
    if (this.timer === 0) {
      this.timer = (this.period * 2) + 1;
      this.dutyPos = (this.dutyPos - 1) & 0x07;
      this.updateOutput();
    } else {
      this.timer--;
    }
  }

  clockEnvelope() {
    this.envelope.clock();
    this.updateOutput();
  }

  clockLengthCounter() {
    this.envelope.lengthCounter.tick();
    this.updateOutput();
  }

  clockSweep() {
    if (this.sweepDivider > 0) {
      this.sweepDivider--;
    }
    if (this.sweepDivider === 0) {
      if (this.sweepShift > 0 && this.sweepEnabled && this.period >= 8 && this.sweepTarget <= 0x7ff) {
        this.setPeriod(this.sweepTarget);
      }
      this.sweepDivider = this.sweepPeriod;
    }

    if (this.sweepReload) {
      this.sweepDivider = this.sweepPeriod;
      this.sweepReload = false;
    }
    this.updateOutput();
  }

  writeControl(value: number) {
    this.envelope.initialize(value);
    this.duty = (value >> 6) & 0x03;
    this.updateOutput();
  }

  writeSweep(value: number) {
    this.sweepEnabled = (value & 0x80) !== 0;
    this.sweepNegate = (value & 0x08) !== 0;
    this.sweepPeriod = ((value >> 4) & 0x07) + 1;
    this.sweepShift = value & 0x07;
    this.sweepReload = true;
    this.updateSweepTarget();
  }

  writeTimerLow(value: number) {
    this.setPeriod((this.period & 0x700) | (value & 0xff));
  }

  writeTimerHigh(value: number) {
    this.envelope.lengthCounter.load((value >> 3) & 0x1f);
    this.setPeriod((this.period & 0xff) | ((value & 0x07) << 8));
    this.dutyPos = 0;
    this.envelope.resetEnvelope();
  }

  reloadLengthCounter() {
    this.envelope.lengthCounter.reload();
  }

  toJSON() {
    return { ...toJSON<SquareChannel>(this), envelope: this.envelope.toJSON() };
  }

  fromJSON(state: ReturnType<SquareChannel["toJSON"]>) {
    if (!state) return;
    fromJSON<SquareChannel>(this, state);
    if (state.envelope) {
      this.envelope.fromJSON(state.envelope);
    }
    this.setPeriod(this.period);
    this.updateOutput();
  }
}

class TriangleChannel {
  readonly JSON_PROPERTIES;
  lengthCounter: ApuLengthCounter;
  declare period: number;
  declare timer: number;
  declare sequencePos: number;
  declare linearCounter: number;
  declare linearCounterReload: number;
  declare linearReloadFlag: boolean;
  declare linearControlFlag: boolean;

  constructor() {
    this.lengthCounter = new ApuLengthCounter("triangle");
    this.JSON_PROPERTIES = [
      "period",
      "timer",
      "sequencePos",
      "linearCounter",
      "linearCounterReload",
      "linearReloadFlag",
      "linearControlFlag",
    ] as const;
    this.reset(false);
  }

  reset(softReset: boolean) {
    this.lengthCounter.reset(softReset);
    this.period = 0;
    this.timer = 0;
    this.sequencePos = 0;
    this.linearCounter = 0;
    this.linearCounterReload = 0;
    this.linearReloadFlag = false;
    this.linearControlFlag = false;
  }

  setEnabled(enabled: boolean) {
    this.lengthCounter.setEnabled(enabled);
  }

  clockTimer() {
    if (this.timer === 0) {
      this.timer = this.period;
      if (this.lengthCounter.getStatus() && this.linearCounter > 0) {
        this.sequencePos = (this.sequencePos + 1) & 0x1f;
      }
    } else {
      this.timer--;
    }
  }

  clockLinearCounter() {
    if (this.linearReloadFlag) {
      this.linearCounter = this.linearCounterReload;
    } else if (this.linearCounter > 0) {
      this.linearCounter--;
    }

    if (!this.linearControlFlag) {
      this.linearReloadFlag = false;
    }
  }

  clockLengthCounter() {
    this.lengthCounter.tick();
  }

  reloadLengthCounter() {
    this.lengthCounter.reload();
  }

  writeControl(value: number) {
    this.linearControlFlag = (value & 0x80) !== 0;
    this.linearCounterReload = value & 0x7f;
    this.lengthCounter.initialize(this.linearControlFlag);
  }

  writeTimerLow(value: number) {
    this.period = (this.period & 0x700) | (value & 0xff);
  }

  writeTimerHigh(value: number) {
    this.lengthCounter.load((value >> 3) & 0x1f);
    this.period = (this.period & 0xff) | ((value & 0x07) << 8);
    this.linearReloadFlag = true;
  }

  getOutput() {
    if (!this.lengthCounter.getStatus() || this.linearCounter === 0) return 0;
    return TRI_SEQUENCE[this.sequencePos];
  }

  toJSON() {
    return { ...toJSON<TriangleChannel>(this), lengthCounter: this.lengthCounter.toJSON() };
  }

  fromJSON(state: ReturnType<TriangleChannel["toJSON"]>) {
    if (!state) return;
    fromJSON<TriangleChannel>(this, state);
    if (state.lengthCounter) {
      this.lengthCounter.fromJSON(state.lengthCounter);
    }
  }
}

class NoiseChannel {
  readonly JSON_PROPERTIES;
  envelope: ApuEnvelope;
  declare period: number;
  declare timer: number;
  declare shiftRegister: number;
  declare modeFlag: boolean;
  declare output: number;

  constructor() {
    this.envelope = new ApuEnvelope("noise");
    this.JSON_PROPERTIES = [
      "period",
      "timer",
      "shiftRegister",
      "modeFlag",
      "output",
    ] as const;
    this.reset(false);
  }

  reset(softReset: boolean) {
    this.envelope.reset(softReset);
    this.period = NOISE_PERIOD_NTSC[0] - 1;
    this.timer = 0;
    this.shiftRegister = 1;
    this.modeFlag = false;
    this.output = 0;
  }

  setEnabled(enabled: boolean) {
    this.envelope.lengthCounter.setEnabled(enabled);
    this.updateOutput();
  }

  updateOutput() {
    if ((this.shiftRegister & 1) === 1) {
      this.output = 0;
    } else {
      this.output = this.envelope.getVolume();
    }
  }

  clockTimer() {
    if (this.timer === 0) {
      this.timer = this.period;
      const bit0 = this.shiftRegister & 1;
      const tap = (this.shiftRegister >> (this.modeFlag ? 6 : 1)) & 1;
      const feedback = bit0 ^ tap;
      this.shiftRegister >>= 1;
      this.shiftRegister |= (feedback << 14);
      this.updateOutput();
    } else {
      this.timer--;
    }
  }

  clockEnvelope() {
    this.envelope.clock();
    this.updateOutput();
  }

  clockLengthCounter() {
    this.envelope.lengthCounter.tick();
    this.updateOutput();
  }

  reloadLengthCounter() {
    this.envelope.lengthCounter.reload();
  }

  writeControl(value: number) {
    this.envelope.initialize(value);
    this.updateOutput();
  }

  writePeriod(value: number) {
    this.period = NOISE_PERIOD_NTSC[value & 0x0f] - 1;
    this.modeFlag = (value & 0x80) !== 0;
  }

  writeLength(value: number) {
    this.envelope.lengthCounter.load((value >> 3) & 0x1f);
    this.envelope.resetEnvelope();
  }

  toJSON() {
    return { ...toJSON<NoiseChannel>(this), envelope: this.envelope.toJSON() };
  }

  fromJSON(state: ReturnType<NoiseChannel["toJSON"]>) {
    if (!state) return;
    fromJSON<NoiseChannel>(this, state);
    if (state.envelope) {
      this.envelope.fromJSON(state.envelope);
    }
    this.updateOutput();
  }
}

class DmcChannel {
  readonly JSON_PROPERTIES;
  apu: PAPU;
  nes: NES;
  declare sampleAddress: number;
  declare sampleLength: number;
  declare irqEnabled: boolean;
  declare loopFlag: boolean;
  declare rateIndex: number;
  declare outputLevel: number;
  declare currentAddress: number;
  declare bytesRemaining: number;
  declare sampleBuffer: number;
  declare bufferEmpty: boolean;
  declare shiftRegister: number;
  declare bitsRemaining: number;
  declare silence: boolean;
  declare timer: number;
  declare enabled: boolean;
  declare timerPeriod: number;

  constructor(apu: PAPU) {
    this.apu = apu;
    this.nes = apu.nes;
    this.JSON_PROPERTIES = [
      "irqEnabled",
      "loopFlag",
      "rateIndex",
      "outputLevel",
      "sampleAddress",
      "sampleLength",
      "currentAddress",
      "bytesRemaining",
      "sampleBuffer",
      "bufferEmpty",
      "shiftRegister",
      "bitsRemaining",
      "silence",
      "timer",
      "enabled",
    ] as const;
    this.reset(false);
  }

  reset(softReset: boolean) {
    if (!softReset) {
      this.sampleAddress = 0xc000;
      this.sampleLength = 1;
    }

    this.irqEnabled = false;
    this.loopFlag = false;
    this.rateIndex = 0;
    this.outputLevel = 0;
    this.currentAddress = 0;
    this.bytesRemaining = 0;
    this.sampleBuffer = 0;
    this.bufferEmpty = true;
    this.shiftRegister = 0;
    this.bitsRemaining = 8;
    this.silence = true;
    this.timer = 0;
    this.enabled = false;
    this.setRate(this.rateIndex);
    this.timer = this.timerPeriod;
  }

  setRate(rateIndex: number) {
    this.rateIndex = rateIndex & 0x0f;
    this.timerPeriod = DMC_PERIOD_NTSC[this.rateIndex] - 1;
  }

  setEnabled(enabled: boolean) {
    this.enabled = !!enabled;
    if (!this.enabled) {
      this.bytesRemaining = 0;
      return;
    }

    if (this.bytesRemaining === 0) {
      this.currentAddress = this.sampleAddress;
      this.bytesRemaining = this.sampleLength;
    }
    if (this.bufferEmpty && this.bytesRemaining > 0) {
      this.fetchSample();
    }
  }

  clockTimer() {
    if (this.timer === 0) {
      this.timer = this.timerPeriod;
      if (!this.silence) {
        if (this.shiftRegister & 1) {
          if (this.outputLevel <= 125) this.outputLevel += 2;
        } else {
          if (this.outputLevel >= 2) this.outputLevel -= 2;
        }
      }

      this.shiftRegister >>= 1;
      this.bitsRemaining--;
      if (this.bitsRemaining === 0) {
        this.bitsRemaining = 8;
        if (this.bufferEmpty) {
          this.silence = true;
        } else {
          this.silence = false;
          this.shiftRegister = this.sampleBuffer;
          this.bufferEmpty = true;
        }
      }

      if (this.bufferEmpty && this.bytesRemaining > 0) {
        this.fetchSample();
      }
    } else {
      this.timer--;
    }
  }

  fetchSample() {
    if (!this.nes || !this.nes.cpu) return;
    this.nes.cpu.haltCycles(4);
    const value = this.nes.cpu.cpuRead(this.currentAddress);
    this.sampleBuffer = value & 0xff;
    this.bufferEmpty = false;

    this.currentAddress = (this.currentAddress + 1) & 0xffff;
    if (this.currentAddress === 0) {
      this.currentAddress = 0x8000;
    }

    this.bytesRemaining--;
    if (this.bytesRemaining === 0) {
      if (this.loopFlag) {
        this.currentAddress = this.sampleAddress;
        this.bytesRemaining = this.sampleLength;
      } else if (this.irqEnabled) {
        this.apu.setDmcIrq(true);
      }
    }
  }

  writeControl(value: number) {
    this.irqEnabled = (value & 0x80) !== 0;
    this.loopFlag = (value & 0x40) !== 0;
    this.setRate(value & 0x0f);
    if (!this.irqEnabled) {
      this.apu.setDmcIrq(false);
    }
  }

  writeDirectLoad(value: number) {
    this.outputLevel = value & 0x7f;
  }

  writeSampleAddress(value: number) {
    this.sampleAddress = 0xc000 | ((value & 0xff) << 6);
  }

  writeSampleLength(value: number) {
    this.sampleLength = ((value & 0xff) << 4) | 0x01;
  }

  getOutput() {
    return this.outputLevel;
  }

  getStatus() {
    return this.bytesRemaining > 0;
  }

  toJSON() {
    return toJSON<DmcChannel>(this);
  }

  fromJSON(state: ReturnType<DmcChannel["toJSON"]>) {
    if (!state) return;
    fromJSON<DmcChannel>(this, state);
    this.setRate(this.rateIndex);
  }
}

export class PAPU {
  nes: NES;
  square1: SquareChannel;
  square2: SquareChannel;
  triangle: TriangleChannel;
  noise: NoiseChannel;
  dmc: DmcChannel;
  expansionSources: Map<string, ExpansionAudio>;
  expansionList: ExpansionAudio[];
  square_table: Float32Array;
  tnd_table: Float32Array;
  panning: Record<ChannelName, { l: number; r: number }>;
  channelMute: Record<string, boolean>;
  channelSolo: Record<string, boolean>;
  soloActive: boolean;
  sampleRate: number;
  cpuFreq: number;
  sampleCycles: number;
  sampleCounter: number;
  dcLeft: number;
  dcRight: number;
  dcAlpha: number;
  frameCounterMode: number;
  frameCounterStep: number;
  private nextFrameCounterCycle = FRAME_COUNTER_STEPS_NTSC[4][0].cycles;
  frameCounterCycle: number;
  frameIrqInhibit: boolean;
  frameIrq: boolean;
  dmcIrq: boolean;
  frameCounterDelay: number;
  frameCounterPending: number | null;

  constructor(nes: NES) {
    this.nes = nes;
    this.square1 = new SquareChannel("square1", true);
    this.square2 = new SquareChannel("square2", false);
    this.triangle = new TriangleChannel();
    this.noise = new NoiseChannel();
    this.dmc = new DmcChannel(this);

    this.expansionSources = new Map<string, ExpansionAudio>();
    this.expansionList = [];

    this.square_table = this.buildSquareTable();
    this.tnd_table = this.buildTndTable();

    this.panning = {
      square1: { l: 0.5, r: 0.5 },
      square2: { l: 0.5, r: 0.5 },
      triangle: { l: 0.5, r: 0.5 },
      noise: { l: 0.5, r: 0.5 },
      dmc: { l: 0.5, r: 0.5 },
      expansion: { l: 0.5, r: 0.5 },
    };

    this.channelMute = {
      square1: false,
      square2: false,
      triangle: false,
      noise: false,
      dmc: false,
      expansion: false,
    };
    this.channelSolo = {
      square1: false,
      square2: false,
      triangle: false,
      noise: false,
      dmc: false,
      expansion: false,
    };
    this.soloActive = false;

    this.sampleRate = nes?.opts?.sampleRate || 44100;
    this.cpuFreq = CPU_FREQ_NTSC;
    this.sampleCycles = this.cpuFreq / this.sampleRate;
    this.sampleCounter = 0;

    this.dcLeft = 0;
    this.dcRight = 0;
    this.dcAlpha = 0.001;
    this.updateDcFilter();

    this.frameCounterMode = 0;
    this.frameCounterStep = 0;
    this.frameCounterCycle = 0;
    this.nextFrameCounterCycle = FRAME_COUNTER_STEPS_NTSC[this.frameCounterMode ? 5 : 4][0].cycles;
    this.frameIrqInhibit = false;
    this.frameIrq = false;
    this.dmcIrq = false;
    this.frameCounterDelay = 0;
    this.frameCounterPending = null;

    this.reset();
  }

  buildSquareTable() {
    const table = new Float32Array(31 << 4);
    for (let i = 0; i < table.length; i++) {
      const n = i * 0.0625; // 1/16 - faster than division
      table[i] = n === 0 ? 0 : 95.52 / (8128.0 / n + 100);
    }
    return table;
  }

  buildTndTable() {
    const max = 203 << 4;
    const table = new Float32Array(max);
    for (let i = 0; i < table.length; i++) {
      const n = i * 0.0625; // 1/16 - faster than division
      table[i] = n === 0 ? 0 : 163.67 / (24329.0 / n + 100);
    }
    return table;
  }

  updateDcFilter() {
    const cutoff = 10;
    this.dcAlpha = 1 - Math.exp(-2 * Math.PI * cutoff / this.sampleRate);
  }

  reset() {
    this.square1.reset(false);
    this.square2.reset(false);
    this.triangle.reset(false);
    this.noise.reset(false);
    this.dmc.reset(false);

    this.frameCounterMode = 0;
    this.frameCounterStep = 0;
    this.frameCounterCycle = 0;
    this.nextFrameCounterCycle = FRAME_COUNTER_STEPS_NTSC[this.frameCounterMode ? 5 : 4][0].cycles;
    this.frameIrqInhibit = false;
    this.frameIrq = false;
    this.dmcIrq = false;
    this.frameCounterDelay = 0;
    this.frameCounterPending = null;

    this.sampleCounter = 0;
    this.dcLeft = 0;
    this.dcRight = 0;
  }

  setSampleRate(rate: number, resetCounter = true) {
    this.sampleRate = rate || 44100;
    this.sampleCycles = this.cpuFreq / this.sampleRate;
    this.updateDcFilter();
    if (resetCounter) {
      this.sampleCounter = 0;
    }
  }

  setExpansionAudioSource(name: string, source: ExpansionAudio) {
    if (!name || !source) return;
    this.expansionSources.set(name, source);
    this.expansionList = Array.from(this.expansionSources.values());
  }

  clearExpansionAudioSources() {
    this.expansionSources.clear();
    this.expansionList = [];
  }

  isChannelActive(name: string) {
    if (this.soloActive) {
      return !!this.channelSolo[name];
    }
    return !this.channelMute[name];
  }

  setChannelMute(name: string, muted = true) {
    if (!(name in this.channelMute)) return;
    this.channelMute[name] = !!muted;
  }

  setChannelSolo(name: string, enabled = true) {
    if (!(name in this.channelSolo)) return;
    this.channelSolo[name] = !!enabled;
    this.soloActive = Object.values(this.channelSolo).some(Boolean);
  }

  clearChannelSolo() {
    for (const key of Object.keys(this.channelSolo)) {
      this.channelSolo[key] = false;
    }
    this.soloActive = false;
  }

  resetChannelMix() {
    for (const key of Object.keys(this.channelMute)) {
      this.channelMute[key] = false;
    }
    this.clearChannelSolo();
  }

  setFrameIrq(value: boolean) {
    this.frameIrq = !!value;
    if (this.frameIrq && this.nes?.cpu) {
      this.nes.cpu.requestIrq(this.nes.cpu.IRQ_NORMAL);
    }
  }

  setDmcIrq(value: boolean) {
    this.dmcIrq = !!value;
    if (this.dmcIrq && this.nes?.cpu) {
      this.nes.cpu.requestIrq(this.nes.cpu.IRQ_NORMAL);
    }
  }

  clearFrameIrq() {
    if (!this.frameIrq) return;
    this.frameIrq = false;
    if (!this.dmcIrq && this.nes?.cpu) {
      this.nes.cpu.clearIrq(this.nes.cpu.IRQ_NORMAL);
    }
  }

  clearDmcIrq() {
    if (!this.dmcIrq) return;
    this.dmcIrq = false;
    if (!this.frameIrq && this.nes?.cpu) {
      this.nes.cpu.clearIrq(this.nes.cpu.IRQ_NORMAL);
    }
  }

  readReg(addr: number) {
    if (addr !== 0x4015) return undefined;

    let status = 0;
    status |= this.square1.envelope.lengthCounter.getStatus() ? 0x01 : 0x00;
    status |= this.square2.envelope.lengthCounter.getStatus() ? 0x02 : 0x00;
    status |= this.triangle.lengthCounter.getStatus() ? 0x04 : 0x00;
    status |= this.noise.envelope.lengthCounter.getStatus() ? 0x08 : 0x00;
    status |= this.dmc.getStatus() ? 0x10 : 0x00;
    status |= this.frameIrq ? 0x40 : 0x00;
    status |= this.dmcIrq ? 0x80 : 0x00;

    this.clearFrameIrq();
    return status & 0xff;
  }

  writeReg(addr: number, value: number) {
    const val = value & 0xff;
    switch (addr) {
      case 0x4000:
        this.square1.writeControl(val);
        return;
      case 0x4001:
        this.square1.writeSweep(val);
        return;
      case 0x4002:
        this.square1.writeTimerLow(val);
        return;
      case 0x4003:
        this.square1.writeTimerHigh(val);
        return;
      case 0x4004:
        this.square2.writeControl(val);
        return;
      case 0x4005:
        this.square2.writeSweep(val);
        return;
      case 0x4006:
        this.square2.writeTimerLow(val);
        return;
      case 0x4007:
        this.square2.writeTimerHigh(val);
        return;
      case 0x4008:
        this.triangle.writeControl(val);
        return;
      case 0x400a:
        this.triangle.writeTimerLow(val);
        return;
      case 0x400b:
        this.triangle.writeTimerHigh(val);
        return;
      case 0x400c:
        this.noise.writeControl(val);
        return;
      case 0x400e:
        this.noise.writePeriod(val);
        return;
      case 0x400f:
        this.noise.writeLength(val);
        return;
      case 0x4010:
        this.dmc.writeControl(val);
        return;
      case 0x4011:
        this.dmc.writeDirectLoad(val);
        return;
      case 0x4012:
        this.dmc.writeSampleAddress(val);
        return;
      case 0x4013:
        this.dmc.writeSampleLength(val);
        return;
      case 0x4015:
        this.square1.setEnabled((val & 0x01) !== 0);
        this.square2.setEnabled((val & 0x02) !== 0);
        this.triangle.setEnabled((val & 0x04) !== 0);
        this.noise.setEnabled((val & 0x08) !== 0);
        this.dmc.setEnabled((val & 0x10) !== 0);
        this.clearDmcIrq();
        return;
      case 0x4017:
        this.frameCounterPending = val;
        this.frameCounterDelay = (this.nes?.cpu?.cycleCount & 1) ? 4 : 3;
        this.frameIrqInhibit = (val & 0x40) !== 0;
        if (this.frameIrqInhibit) {
          this.clearFrameIrq();
        }
        return;
      default:
        return;
    }
  }

  applyFrameCounter(value: number) {
    this.frameCounterMode = (value & 0x80) ? 1 : 0;
    this.frameCounterStep = 0;
    this.frameCounterCycle = 0;
    this.nextFrameCounterCycle = FRAME_COUNTER_STEPS_NTSC[this.frameCounterMode ? 5 : 4][0].cycles;
    if (this.frameCounterMode === 1) {
      this.clockQuarterFrame();
      this.clockHalfFrame();
      this.reloadLengthCounters();
    }
  }

  clockQuarterFrame() {
    this.square1.clockEnvelope();
    this.square2.clockEnvelope();
    this.triangle.clockLinearCounter();
    this.noise.clockEnvelope();
  }

  clockHalfFrame() {
    this.square1.clockLengthCounter();
    this.square2.clockLengthCounter();
    this.triangle.clockLengthCounter();
    this.noise.clockLengthCounter();
    this.square1.clockSweep();
    this.square2.clockSweep();
  }

  reloadLengthCounters() {
    this.square1.reloadLengthCounter();
    this.square2.reloadLengthCounter();
    this.triangle.reloadLengthCounter();
    this.noise.reloadLengthCounter();
  }

  stepFrameCounter() {
    if (this.frameCounterDelay > 0) {
      this.frameCounterDelay--;
      if (this.frameCounterDelay === 0 && this.frameCounterPending !== null) {
        this.applyFrameCounter(this.frameCounterPending);
        this.frameCounterPending = null;
      }
    }

    if (++this.frameCounterCycle !== this.nextFrameCounterCycle) return;
    const steps = FRAME_COUNTER_STEPS_NTSC[this.frameCounterMode ? 5 : 4];
    const step = steps[this.frameCounterStep];
    if (step.quarter) this.clockQuarterFrame();
    if (step.half) this.clockHalfFrame();
    if (step.quarter || step.half) this.reloadLengthCounters();
    if (step.irq && !this.frameIrqInhibit) this.setFrameIrq(true);
    if (++this.frameCounterStep === steps.length) {
      this.frameCounterStep = 0;
      this.frameCounterCycle = 0;
    }
    this.nextFrameCounterCycle = steps[this.frameCounterStep].cycles;
  }

  clockFrameCounter(cpuCycles: number) {
    if (!cpuCycles) return;

    for (let i = 0; i < cpuCycles; i++) {
      this.stepFrameCounter();
      this.square1.clockTimer();
      this.square2.clockTimer();
      this.triangle.clockTimer();
      this.noise.clockTimer();
      this.dmc.clockTimer();

      if (this.expansionList.length) {
        for (const source of this.expansionList) {
          if (source && typeof source.clock === "function") {
            source.clock(1);
          }
        }
      }

      this.sampleCounter += 1;
      if (this.sampleCounter >= this.sampleCycles) {
        this.sampleCounter -= this.sampleCycles;
        this.sample();
      }
    }
  }

  sample() {
    const sq1 = this.isChannelActive("square1") ? this.square1.output : 0;
    const sq2 = this.isChannelActive("square2") ? this.square2.output : 0;
    const tri = this.isChannelActive("triangle") ? this.triangle.getOutput() : 0;
    const noi = this.isChannelActive("noise") ? this.noise.output : 0;
    const dmc = this.isChannelActive("dmc") ? this.dmc.getOutput() : 0;

    const pulseL = (sq1 * this.panning.square1.l) + (sq2 * this.panning.square2.l);
    const pulseR = (sq1 * this.panning.square1.r) + (sq2 * this.panning.square2.r);

    const tndL = (tri * 3 * this.panning.triangle.l) +
      (noi * 2 * this.panning.noise.l) +
      (dmc * this.panning.dmc.l);
    const tndR = (tri * 3 * this.panning.triangle.r) +
      (noi * 2 * this.panning.noise.r) +
      (dmc * this.panning.dmc.r);

    // Optimize: (x + 0.5) | 0 is faster than Math.round, ternary is faster than Math.min
    const sqLen = this.square_table.length - 1;
    const tndLen = this.tnd_table.length - 1;
    let pulseIndexL = (pulseL * 16 + 0.5) | 0;
    let pulseIndexR = (pulseR * 16 + 0.5) | 0;
    let tndIndexL = (tndL * 16 + 0.5) | 0;
    let tndIndexR = (tndR * 16 + 0.5) | 0;
    pulseIndexL = pulseIndexL > sqLen ? sqLen : pulseIndexL;
    pulseIndexR = pulseIndexR > sqLen ? sqLen : pulseIndexR;
    tndIndexL = tndIndexL > tndLen ? tndLen : tndIndexL;
    tndIndexR = tndIndexR > tndLen ? tndLen : tndIndexR;

    let sampleL = this.square_table[pulseIndexL] + this.tnd_table[tndIndexL];
    let sampleR = this.square_table[pulseIndexR] + this.tnd_table[tndIndexR];

    if (this.expansionList.length && this.isChannelActive("expansion")) {
      let exp = 0;
      for (const source of this.expansionList) {
        if (source && typeof source.getSample === "function") {
          exp += source.getSample();
        }
      }
      sampleL += exp * this.panning.expansion.l;
      sampleR += exp * this.panning.expansion.r;
    }

    this.dcLeft += (sampleL - this.dcLeft) * this.dcAlpha;
    this.dcRight += (sampleR - this.dcRight) * this.dcAlpha;
    sampleL -= this.dcLeft;
    sampleR -= this.dcRight;

    if (sampleL > 1) sampleL = 1;
    if (sampleL < -1) sampleL = -1;
    if (sampleR > 1) sampleR = 1;
    if (sampleR < -1) sampleR = -1;

    const onSample = this.nes?.opts?.onAudioSample;
    if (typeof onSample === "function") {
      onSample(sampleL, sampleR);
    }
  }

  toJSON() {
    return {
      stateVersion: 3,
      square1: this.square1.toJSON(),
      square2: this.square2.toJSON(),
      triangle: this.triangle.toJSON(),
      noise: this.noise.toJSON(),
      dmc: this.dmc.toJSON(),
      frameCounterMode: this.frameCounterMode,
      frameCounterStep: this.frameCounterStep,
      frameCounterCycle: this.frameCounterCycle,
      frameIrqInhibit: this.frameIrqInhibit,
      frameIrq: this.frameIrq,
      dmcIrq: this.dmcIrq,
      frameCounterDelay: this.frameCounterDelay,
      frameCounterPending: this.frameCounterPending,
      sampleCounter: this.sampleCounter,
      dcLeft: this.dcLeft,
      dcRight: this.dcRight,
    };
  }

  fromJSON(state: ReturnType<PAPU["toJSON"]>) {
    if (!state || state.stateVersion !== 3) {
      throw new Error(`APU save state version not supported (got v${state?.stateVersion}, expected v3)`);
    }
    if (state.square1) this.square1.fromJSON(state.square1);
    if (state.square2) this.square2.fromJSON(state.square2);
    if (state.triangle) this.triangle.fromJSON(state.triangle);
    if (state.noise) this.noise.fromJSON(state.noise);
    if (state.dmc) this.dmc.fromJSON(state.dmc);
    this.frameCounterMode = state.frameCounterMode || 0;
    this.frameCounterStep = state.frameCounterStep || 0;
    this.frameCounterCycle = state.frameCounterCycle || 0;
    const steps = FRAME_COUNTER_STEPS_NTSC[this.frameCounterMode ? 5 : 4];
    this.nextFrameCounterCycle = steps[this.frameCounterStep]?.cycles ?? Infinity;
    this.frameIrqInhibit = !!state.frameIrqInhibit;
    this.frameIrq = !!state.frameIrq;
    this.dmcIrq = !!state.dmcIrq;
    this.frameCounterDelay = state.frameCounterDelay || 0;
    this.frameCounterPending = state.frameCounterPending ?? null;
    this.sampleCounter = state.sampleCounter || 0;
    this.dcLeft = state.dcLeft || 0;
    this.dcRight = state.dcRight || 0;
  }
}
