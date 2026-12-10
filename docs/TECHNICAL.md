# ts-NES technical reference

ts-NES models the CPU, picture processing unit (PPU), audio processing unit (APU), and cartridge mapper as separate TypeScript components. The CPU drives emulation time. The browser console schedules frames, displays pixels, plays samples, and delivers input.

| For questions about | See |
| --- | --- |
| How a frame advances, region differences, or browser pacing | [Frame execution and timing](#frame-execution-and-timing) |
| Instructions, interrupts, DMA, or reset | [CPU](#cpu) |
| Pixels, registers, scrolling, or VBlank | [PPU](#ppu) |
| Bus hooks, A12 IRQs, bank switching, or supported boards | [Mapper interface](#mapper-interface) · [Cartridge mappers](#cartridge-mappers) |
| Sound synthesis, expansion chips, or the browser audio queue | [APU and mixing](#apu-and-mixing) · [Browser audio](#browser-audio) |
| Snapshot format, slots, or shortcuts | [Save states](#save-states) |
| A broken status bar, corrupted graphics, or a silent game | [Debugging](#debugging) · [Hardware references](#hardware-references) |

## Frame execution and timing

`NES.loadROM()` parses the cartridge and installs its mapper as `nes.mmap`. The core owns the two controllers, the CPU, the PPU, and the APU (`nes.papu`). Module consumers can supply `onFrame` and `onAudioSample` callbacks when constructing `NES`. [NES core](../src/nes.ts) · [ROM parser](../src/rom.ts) · [Public exports](../src/index.ts)

1. `NES.frame()` clears the frame-completion flag with `ppu.startFrame()`, then calls `cpu.step()` until the PPU completes a frame or the core is stopped.
2. On each timed CPU bus access, `_startCycle()` advances the counters, calls `ppu.clockCpuCycle()`, then calls `mapper.step(1)` and `mapper.cpuClock(1)`. The read or write takes effect. At `_endCycle()` the CPU samples the NMI edge and IRQ level. DMA stalls also advance these clocks. The compatibility method `NES.catchUp()` is empty.
3. After each CPU step, `papu.clockFrameCounter(cpuCycles)` advances the sound hardware by the returned cycle count if sound emulation is enabled.
4. On entering scanline 240, `PPU.sendFrame()` passes its framebuffer to `nes.ui.writeFrame` (the host's `onFrame` callback) and sets `frameComplete`. VBlank begins later, at dot 1 of the region's VBlank scanline.

`region: "auto"` uses the ROM hint, with NTSC as the default. An explicit region overrides that choice. `preferredFrameRate` overrides the recommended presentation rate. The PPU uses an integer accumulator so that PAL emits exactly 16 dots per five CPU cycles. [Region settings](../src/nes.ts) · [PPU clock](../src/ppu.ts)

| Region | PPU dots per CPU cycle | CPU start/end clock counts | Scanlines per frame | VBlank scanlines | Recommended frames/s |
| --- | --- | --- | --- | --- | --- |
| NTSC | 3 | 6 / 6 | 262 | 241–260 | 60 |
| PAL | 16/5 | 8 / 8 | 312 | 241–310 | 50 |
| Dendy | 3 | 7 / 8 | 312 | 291–310 | 50 |

The NTSC CPU runs at about 1.790 MHz and the PPU at 5.369 MHz. A full frame spans 89,342 PPU dots, or about 29,780 CPU cycles. With rendering enabled, the NTSC PPU skips one dot on odd frames. At 48 kHz, a nominal 60 Hz frame yields about 800 stereo samples.

### Browser presentation

The standalone entry mounts the shared console when the DOM is ready. The Play build exports `mountConsole()` for a host page and bundles the audio worklet into the single JavaScript file. [Standalone entry](../src/nes-init.ts) · [Shared console](../src/nes-console.ts) · [Build script](../scripts/build-app.ts)

The console uses `requestAnimationFrame` and `nes.frameTime` to decide when a frame is due. It carries the fractional interval forward and discards whole elapsed intervals after a suspended tab resumes. A normal update runs one frame, then up to four extra frames if audio is running low. Holding **F** runs four frames per update and skips the audio top-up. After flushing audio, the console converts the latest 256 × 240 `Uint32Array` framebuffer from `0xRRGGBB` to opaque RGBA, writes it to the canvas once, and polls the gamepad.

## CPU

The 2A03 core exposes registers `A`, `X`, `Y`, `SP`, `P`, and `PC`. Its 2 KiB `ram` is mirrored through CPU address `$1FFF`. The separate 64 KiB `mem` array records values for legacy debuggers. Timed reads and writes use the bus decoder, and `dataBus` retains the last bus value for open-bus reads. [CPU implementation](../src/cpu.ts)

### Opcode dispatch and addressing

Each opcode byte indexes two shared 256-entry tables. `OPCODES` holds method references invoked with the active CPU as `this`. `ADDRESS_MODES` is a byte array indexed by the same opcode. Both tables are built at module scope. Unofficial handlers include SLO, RLA, SRE, RRA, SAX, LAX, DCP, ISB, AAC, ASR, ARR, ATX, AXS, SHY, SHX, SHAA, SHAZ, TAS, ANE, LAS, and HLT.

| `AddressMode` (value) | Example | Bus behavior |
| --- | --- | --- |
| `Acc` (1), `Imp` (2) | `ASL A`, `CLC` | Accumulator or implied operand |
| `Imm` (3), `Rel` (4) | `LDA #$44`, `BEQ label` | Immediate byte or signed branch displacement |
| `Zero` (5), `ZeroX` (6), `ZeroY` (7) | `LDA $44`, `LDA $44,X`, `STX $44,Y` | Zero-page address with optional 8-bit indexing |
| `Ind` (8), `IndX` (9) | `JMP ($4400)`, `LDA ($44,X)` | Indirect jump or indexed zero-page pointer |
| `IndY` (10), `IndYW` (11) | `LDA ($44),Y`, `STA ($44),Y` | Add Y after reading the zero-page pointer |
| `Abs` (12) | `LDA $4400` | 16-bit address |
| `AbsX` (13), `AbsXW` (14) | `LDA $4400,X`, `STA $4400,X` | Absolute indexed by X |
| `AbsY` (15), `AbsYW` (16) | `LDA $4400,Y`, `STA $4400,Y` | Absolute indexed by Y |
| `None` (0), `Other` (17) | `HLT`, `TAS` | Special dispatch entries with handler-specific behavior |

For indexed absolute and indirect-Y reads, a page crossing adds a bus cycle. The corresponding `W` modes always issue the dummy read at the address formed before the high byte is corrected. These accesses matter when a device observes the bus.

### Interrupts, DMA, and reset

- **Interrupts.** `IRQ_NMI = 1` uses a separate edge latch. Maskable sources are level-sensitive. The APU tracks its frame and DMC IRQs separately and shares `IRQ_NORMAL = 2` on the CPU line. The CPU also defines `IRQ_DMC = 4`. MMC3, MMC5, and FME-7 use `IRQ_EXTERNAL = 8`.
- **DMA.** A write to `$4014` starts `PPU.doDMA(page)`. It copies 256 bytes from that CPU page to OAM, starting at the current OAM address and wrapping at 256. It queues `513 + (cycleCount & 1)` CPU halt cycles. A DMC sample-byte fetch queues four halt cycles.
- **Power-on.** `ramInitPattern` selects `hardware` (a repeating 00/FF pattern), `all_zero`, `all_ff`, or `random`. Power-on initializes registers, reads the reset vector at `$FFFC–$FFFD`, and runs eight startup cycles. The NES powers on the PPU first so those cycles reach it.
- **Soft reset.** The CPU preserves A/X/Y, subtracts three from SP, sets the interrupt-disable flag, reloads the reset vector, and runs the startup cycles. The console-level `NES.reset()` also resets the mapper, PPU, and APU.

## PPU

Visible scanlines 0–239 render 256 pixels each. The PPU fetches tile and attribute bytes, loads pattern data into shift registers, and evaluates up to eight sprites for the next scanline. Sprite evaluation tracks overflow. An opaque sprite 0 pixel overlapping an opaque background pixel can set the sprite 0 hit flag, used by games to time screen splits. The test honors rendering and left-edge clipping and excludes dot 256 (the rightmost pixel). [PPU implementation](../src/ppu.ts)

The pre-render scanline is represented internally as `-1` and clears status flags for the next frame. At VBlank, `beginVBlank()` sets the status bit. When NMI output is enabled, a rising NMI condition starts a three-dot delay. If the condition still holds at expiry, the PPU calls `cpu.setNmiFlag()`.

| Address | Register | Effect |
| --- | --- | --- |
| `$2000` | PPUCTRL | NMI enable, pattern tables, sprite size, VRAM increment, nametable |
| `$2001` | PPUMASK | Show or clip background/sprites, grayscale, color emphasis |
| `$2002` | PPUSTATUS | VBlank, sprite 0 hit, sprite overflow. Reading clears VBlank and the write toggle. |
| `$2003` | OAMADDR | Select sprite RAM address |
| `$2004` | OAMDATA | Read or write sprite RAM |
| `$2005` | PPUSCROLL | Two writes set horizontal and vertical scroll |
| `$2006` | PPUADDR | Two writes set the VRAM address. The second schedules the update with a three-dot delay. |
| `$2007` | PPUDATA | Read or write VRAM through the current address |

The PPU keeps nametable RAM (4 KiB including four-screen space), palette RAM (32 bytes), primary OAM (256 bytes), and secondary OAM (32 bytes) in byte arrays. Its pixel loop writes packed RGB values directly into the framebuffer during visible scanlines.

The scrolling fields are `v` (current address), `t` (temporary address), `x` (fine X), and `w` (write toggle shared by PPUSCROLL and PPUADDR).

## Mapper interface

`BaseMapper` owns PRG, CHR, and RAM page mappings, register ranges, bus-conflict handling, and horizontal, vertical, one-screen, or four-screen nametable routing. It allocates cartridge save RAM, work RAM, mapper RAM, and CHR RAM as required. The CPU and PPU call mapper methods through this common interface. [BaseMapper](../src/mappers/mapper-base.ts) · [MapperContext](../src/types.ts)

| Hook | When the core uses it |
| --- | --- |
| `cpuRead(addr)`, `cpuWrite(addr, value)` | Cartridge memory or mapped CPU registers, including bank selection |
| `ppuRead(addr, kind, ctx)`, `ppuWrite(addr, value, kind, ctx)` | Pattern memory at `$0000–$1FFF` |
| `readNametable(addr, kind, ctx)`, `setNametableByte(addr, value, ctx)` | Nametables at `$2000–$3EFF`. A nullish read or unhandled write falls through to mirrored PPU RAM. |
| `notifyVramAddressChange(addr, ctx)` | Address placed on the 14-bit PPU bus, including pattern fetches |
| `onPpuRegisterWrite(addr, value, ctx)` | CPU writes to PPU registers |
| `onStartScanline(scanline, renderingEnabled, ctx)` | Dot 0 of each scanline |
| `onEndScanline(scanline, ctx)` | Dot 4 of a visible or pre-render scanline with rendering enabled, despite the historical hook name |
| `cpuClock(cycles)` → `processCpuClock()` | Per-cycle work for mappers that opt in via `enableCpuClockHook()`. The separate compatibility hook `step(cycles)` defaults to a no-op. |

`PPU.readVram()` and `writeVram()` call `setBusAddress()` before dispatch. The fetch kind distinguishes `tile`, `attribute`, `bg`, `sprite`, and `cpu` accesses. Palette addresses from `$3F00` use PPU palette RAM. Hooks share a live context with the current dot, scanline, PPU clock, rendering state, scroll registers, and nametable RAM accessors.

**Address notification and IRQs.** A mapper opts into bus notifications with `enableVramAddressHook()`, which sets `hasVramAddressHook`. MMC3 and its derivatives use this path to qualify a rise on address bit 12 (A12) after at least eight low PPU clocks while rendering. An accepted edge reloads or decrements the counter and can assert IRQ when it reaches zero. A separate fallback applies to mappers with `hasScanlineIrq` and `scanlineCounter(ctx)` that have no dedicated address hook. It accepts a rise more than 12 dots after the last high on the same scanline, or on a later scanline. [MMC3 IRQ implementation](../src/mappers/mapper004.ts) · [PPU bus handling](../src/ppu.ts)

`BaseMapper` also declares `hasChrLatch`, `hasNametableOverride`, and `hasPpuA13ChrSwitch`. Those fields default to false. The active paths for latch changes and separate background/sprite banking are implemented in mapper methods. The PPU calls the nametable methods when present.

## Cartridge mappers

The factory resolves the cartridge's mapper ID and submapper. Explicit submapper registrations take precedence over the general ID. For mapper 4 with submapper 0, known PRG+CHR CRC32 values for *StarTropics* and *Zoda's Revenge* select MMC6. The registry exposes `registerMapper()`, `unregisterMapper()`, `isMapperSupported()`, and `getSupportedMappers()`. [Mapper factory](../src/mappers/mapper-factory.ts)

| Mapper ID | Board | Implementation | Distinguishing behavior |
| --- | --- | --- | --- |
| 0 | NROM | [mapper000.ts](../src/mappers/mapper000.ts) | Fixed PRG and CHR mapping |
| 1 | MMC1 / SxROM | [mapper001.ts](../src/mappers/mapper001.ts) | Serial register selects PRG, CHR, and mirroring |
| 2 | UxROM | [mapper002.ts](../src/mappers/mapper002.ts) | Switchable PRG bank |
| 3 | CNROM | [mapper003.ts](../src/mappers/mapper003.ts) | Switchable CHR bank |
| 4 | MMC3 | [mapper004.ts](../src/mappers/mapper004.ts) | Selectable PRG/CHR layout and A12 IRQ |
| 4, submapper 1 | MMC6 | [mapper006.ts](../src/mappers/mapper006.ts) | MMC3 variant with distinct work RAM protection |
| 5 | MMC5 | [mapper005.ts](../src/mappers/mapper005.ts) | Extended nametables, vertical split, separate sprite and background CHR banks |
| 7 | AxROM | [mapper007.ts](../src/mappers/mapper007.ts) | PRG switching and one-screen mirroring |
| 9 | MMC2 | [mapper009.ts](../src/mappers/mapper009.ts) | CHR latches, switchable 8 KiB PRG bank |
| 10 | MMC4 | [mapper010.ts](../src/mappers/mapper010.ts) | CHR latches, switchable 16 KiB PRG bank |
| 11, 144 | Color Dreams | [mapper011.ts](../src/mappers/mapper011.ts) | Shared PRG/CHR banking. On mapper 144 (*Death Race*), ROM supplies bit 0 during a bus conflict. |
| 21 | Konami VRC4a/c | [mapper021.ts](../src/mappers/mapper021.ts) | Variant-specific address lines using the mapper 25 core |
| 25 | Konami VRC2/VRC4 | [mapper025.ts](../src/mappers/mapper025.ts) | Variant-specific banking and VRC4 IRQ |
| 34 | NINA-001/002, BNROM | [mapper034.ts](../src/mappers/mapper034.ts) | NES 2.0 submapper 1 selects NINA and 2 selects BNROM. Legacy fallback chooses NINA when CHR ROM is present, otherwise BNROM. |
| 47 | NES-QJ | [mapper047.ts](../src/mappers/mapper047.ts) | MMC3 with an outer PRG/CHR block selector |
| 66 | GxROM | [mapper066.ts](../src/mappers/mapper066.ts) | PRG and CHR bank selection |
| 69 | Sunsoft FME-7 / 5B | [mapper069.ts](../src/mappers/mapper069.ts) | CPU-cycle IRQ and expansion audio |
| 79 | NINA-03/06 | [mapper079.ts](../src/mappers/mapper079.ts) | PRG and CHR bank selection |

**MMC3 banking.** Four 8 KiB slots span `$8000–$FFFF`. The final bank stays at `$E000`, `$A000` is switchable, and PRG mode exchanges the switchable and next-to-last banks at `$8000` and `$C000`. CHR inversion exchanges the two 2 KiB banks in one half of the pattern table with the four 1 KiB banks in the other half. Games such as *Super Mario Bros. 3* use the A12-driven IRQ for a status-bar split.

**MMC2 and MMC4 latches.** Each pattern-table half has two selectable 4 KiB banks. A fetch at a trigger address chooses a bank, and the mapper applies the pending change at the next address notification. This lets *Mike Tyson's Punch-Out!!* change graphics mid-frame. MMC4 uses the same principle in games such as *Fire Emblem*. The PPU supplies the actual bitplane address, including the tile index times 16, fine Y, and the extra eight bytes for the high plane.

| Pattern table | MMC2 triggers | MMC4 triggers |
| --- | --- | --- |
| Lower | `$0FD8` or `$0FE8` exactly | `$0FD8–$0FDF` or `$0FE8–$0FEF` |
| Upper | `$1FD8–$1FDF` or `$1FE8–$1FEF` | Same ranges as MMC2 |

**MMC5 scanlines and nametables.** MMC5 observes successive nametable reads to detect scanlines, handles a PPU-idle timeout through `processCpuClock()`, and observes control-register writes. Reading the NMI vector at `$FFFA–$FFFB` clears its in-frame, scanline counter, and IRQ state. Its nametable methods select internal RAM, ExRAM, or a fill tile/color. Extended attributes supply per-tile data, vertical split registers control split scrolling, and separate CHR register sets supply background and sprite patterns.

**FME-7 banking and IRQ.** Mapper 69 selects three 8 KiB PRG banks at `$8000–$DFFF`, fixes the final bank at `$E000`, and maps ROM or RAM at `$6000–$7FFF`. CHR banking uses 1 KiB pages. Its 16-bit counter decrements on CPU clocks and asserts an enabled IRQ on underflow.

## APU and mixing

`PAPU` clocks the five native channels, the frame sequencer, and registered expansion sources. It accumulates CPU cycles until an output sample is due. Its time base and frame-counter tables use NTSC timing, including when a different PPU region is selected. [APU implementation](../src/apu.ts)

| Channels | Class | Sound generation |
| --- | --- | --- |
| Pulse 1 and 2 | `SquareChannel` | 12.5%, 25%, 50%, or 75% duty, envelope, and sweep |
| Triangle | `TriangleChannel` | Fixed 32-step waveform gated by length and linear counters |
| Noise | `NoiseChannel` | 15-bit shift register with two feedback modes and an envelope |
| DMC | `DmcChannel` | Delta-modulated sample playback from CPU memory with optional completion IRQ |

Quarter-frame ticks clock envelopes and the triangle linear counter. Half-frame ticks clock length counters and pulse sweeps. The four-step sequence gives roughly 240 quarter-frame ticks per second.

| CPU cycle | Four-step mode | Five-step mode |
| --- | --- | --- |
| 7,457 | Quarter | Quarter |
| 14,913 | Quarter + half | Quarter + half |
| 22,371 | Quarter | Quarter |
| 29,829 | Quarter + half, frame IRQ if enabled | Idle step |
| 37,281 | — | Quarter + half, sequence ends without IRQ |

`sample()` applies per-channel stereo weights (left and right each default to 0.5). For each side it sums the two pulses and separately computes the weighted triangle/noise/DMC input as `3 × triangle + 2 × noise + DMC`. Two non-linear DAC tables are sampled at 1/16 increments. The 496-entry pulse table uses `95.52 / (8128 / n + 100)`, and the 3,248-entry TND table uses `163.67 / (24329 / n + 100)`, with zero output at `n = 0`.

Mappers register named sources with `papu.setExpansionAudioSource(name, source)`. A source supplies `getSample()` and may supply `clock(cycles)`, called with one cycle at a time. `clearExpansionAudioSources()` clears the registrations. Sunsoft 5B synthesizes three tone channels with noise and envelope control. MMC5 preserves its audio registers in save states, and its current `getSample()` returns zero. The mixer adds the panned expansion signal, removes DC with an independent 10 Hz single-pole filter per side, clamps to ±1, and calls `nes.opts.onAudioSample(left, right)`.

## Browser audio

The console uses an `AudioContext` and a stereo `AudioWorkletNode`. Initialization sets the APU sample rate to the actual context rate. Samples cross from the emulation thread to the audio thread in batches. [Console audio code](../src/nes-console.ts) · [AudioWorklet processor](../src/audio-worklet.ts)

| Setting | Value | Meaning |
| --- | --- | --- |
| `AUDIO_BUFFER_SIZE` | 4,096 | Maximum stereo sample frames per main-thread batch |
| `AUDIO_RING_BUFFER_SIZE` | 8,192 | Worklet ring length, with one slot reserved to distinguish full from empty |
| `AUDIO_TARGET_BUFFER_MS` | 80 ms | Desired queue depth, estimated from the audio clock |
| `AUDIO_PREFILL_MAX_FRAMES` / `AUDIO_MAX_CATCHUP_FRAMES` | 8 / 4 | Maximum emulated frames for initial prefill / per-update audio top-up |

`flushAudio()` posts `{ type: 'samples', left, right }` with two `Float32Array` views when a batch fills or the console finishes an update. The worklet stores a ring per channel with shared read and write indices. Available stereo frames equal `(writeIndex - readIndex) & (bufferSize - 1)`. On overrun it drops the oldest unread frame. On underrun it fades the last available sample in the current output block toward zero. An entirely empty block produces silence. The worklet consumes the output block length supplied by the browser.

## Save states

Load the ROM before initializing or restoring a snapshot. The browser console calls `initSaveStates(nes, logStatus, signal)` after `nes.loadROM(romData)`. This connects the save API to the active emulator and installs keyboard shortcuts tied to the console lifetime. [Save-state implementation](../src/nes-save-states.ts) · [Core serialization](../src/nes.ts)

| Path | Save and restore | Storage and lifetime |
| --- | --- | --- |
| Persistent slot | `saveState(slot)` / `loadState(slot)` | JSON in this origin's localStorage, under `nes_savestate_0` through `nes_savestate_9` |
| Quick save | `quickSave()` / `quickLoad()` | One raw snapshot in memory for the current page session |
| File | `downloadState(slot)` / `importState(file, slot)` | Export as `savestate_slot0.json` for slot 0. Import validates the file and writes it to the chosen slot. Call `loadState(slot)` to resume it. |

**F5** quick-saves and **F8** quick-loads. **Shift+1** through **Shift+9** save to slots 0–8. The bare digits **1** through **9** load those same slots. Slot 9 is available through the API. For example, after `await importState(file, 9)` succeeds, `loadState(9)` restores that slot. Shortcuts are ignored while typing in an input or textarea. `listStates()` lists slot metadata, `hasState(slot)` tests for a save, `deleteState(slot)` removes it, and `getStorageUsage()` reports the total across slots.

### Version and wire format

The persistent wrapper has four fields. `version` must equal **3**, `timestamp` is Unix time in milliseconds, `romHash` is the eight-digit uppercase hexadecimal CRC32 of the loaded PRG and CHR data, and `data` contains the encoded NES snapshot. A hash mismatch logs a warning and loading continues. A version mismatch fails the load.

Inside `data`, `stateVersion` must also equal **3**, both at the NES level and on each of `cpu`, `ppu`, `papu`, and `mmap`. The components serialize through `toJSON()` and restore through `fromJSON()`. Together they preserve CPU registers and RAM, PPU memory and rendering position, APU channel and sequencer state, and mapper-specific RAM, banking, latch, and IRQ state.

Persistent saves recursively pack typed arrays as `{ __t__: 'u8', __d__: '<base64 bytes>' }`. The supported tags are `u8`, `i8`, `i32`, and `u32`. Plain arrays of more than 100 integer bytes are also packed as `u8`. Loading decodes these values to numeric arrays for the component restorers. Quick saves bypass the packing and JSON steps.

## Debugging

With the console mounted and a ROM running, **F9** requests a snapshot at the start of the selected scanline. The default is 241 in every region. The dump shows PPU registers and scroll state, nametable and attribute data, palette RAM, the first eight OAM sprites, and samples from both CHR pattern tables. MMC5 adds PRG/CHR modes and banks, ExRAM, fill and split registers, IRQ/multiplier state, and audio register latches. These dumps can be compared with Mesen at the same scanline. [Debug module](../debug/debug.ts)

Run these expressions individually in the browser console.

```js
nes.cpu.PC.toString(16)              // Program counter in hex
nes.cpu.A                            // Accumulator
nes.ppu.scanline                     // Current scanline
nes.ppu.cycle                        // Dot on this scanline
nes.ppu.v.toString(16)               // Current VRAM address
nes.rom.mapperType                   // Loaded cartridge's mapper number
nes.mmap                             // Inspect active mapper registers and counters
nesDebug.targetScanline = 100        // Change the target for the next F9
nesDebug.outputAll()                 // Dump immediately
localStorage.getItem('nes_savestate_0') // Inspect slot 0's serialized wrapper
```

| Symptom | What to inspect |
| --- | --- |
| Black screen at boot | Verify the iNES header starts with `4E 45 53 1A`, the mapper resolves, and the bank at `$FFFC–$FFFD` provides the expected reset vector. |
| Corrupted tiles or large sprites | Check CHR bank mapping, the actual pattern fetch address and latch timing, and the nametable mirroring mode. |
| Split timed by sprite 0 | Check sprite 0 visibility, the first opaque background overlap, left-edge clipping, and the hit bit in PPUSTATUS. |
| Misplaced MMC3 status bar | Trace A12 low time, accepted rising edges, and the IRQ counter's reload and enable state. |
| Incorrect MMC5 split | Inspect repeated nametable reads, the in-frame flag, split tile number, vertical split registers, and ExRAM attribute mode. |
| Silent or choppy audio | Check the AudioContext state after user interaction, worklet initialization, queue depth, and expansion source registration. |
| Save or restore failure | Inspect the wrapper and component versions, active ROM, and console status. If saving hit the localStorage quota, use the slot management API to free space. |

## Hardware references

- Hardware timing, registers, and memory maps. [NESdev Wiki](https://www.nesdev.org/wiki/)
- CPU instructions and addressing modes. [6502 instruction set reference](https://www.masswerk.at/6502/6502_instruction_set.html)
- Cartridge behavior. [MMC2](https://www.nesdev.org/wiki/MMC2) · [MMC3](https://www.nesdev.org/wiki/MMC3) · [MMC5](https://www.nesdev.org/wiki/MMC5)
- Reference emulator for comparing behavior and debug state. [Mesen2](https://github.com/SourMesen/Mesen2)
