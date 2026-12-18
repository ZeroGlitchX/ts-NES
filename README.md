## ts-NES - TypeScript NES Emulator

A modernized Nintendo Entertainment System (NES) emulator written in strict TypeScript. This project focuses on **accuracy, maintainability, and clean architecture**, with particular emphasis on correct mapper behavior and long-term extensibility.

![ts-NES in standby with a mountain lookout on the screen and emulator controls on the right](docs/console.png)

## Features

* ✅ **Static browser build** - TypeScript compiles to ES2022 modules with no runtime dependencies
* ✅ **ES6 Modules** - Clean, maintainable codebase with proper imports/exports
* ✅ **Modern Audio** - AudioWorklet-based sound system
* ✅ **Expansion Audio Bus** - Expansion sources are mixed into APU output (Sunsoft 5B synthesis active; MMC5 register path wired)
* ✅ **Mapper-Agnostic Core** - CPU/PPU interact through mapper hook surfaces and capability flags, not per-mapper branching in CPU/PPU logic
* ✅ **Accurate Mapper Emulation** - Implemented set includes MMC1/MMC2/MMC3/MMC4/MMC5, VRC2/4 variants, FME-7, and more
* ✅ **CHR Latch Accuracy** - Hardware‑accurate MMC2/MMC4 latch triggering using real pattern fetch addresses (fine‑Y + both bitplanes)
* ✅ **Stable IRQ Timing** - MMC3 IRQs driven by true A12 rising‑edge detection
* ✅ **Multiple ROM Loading Options** - Load ROM button, drag & drop, or click overlay
* ✅ **Save States (Strict v3)** - In-memory quick save/load plus persistent slot saves
* ✅ **Gamepad Support** - Native browser Gamepad API integration
* ✅ **Debug Snapshots** - F9 dumps mapper/PPU state at configurable scanline

## Quick Start

Download the standalone HTML, open it in your browser, and choose a local `.nes` file. [Download ts-NES](https://github.com/ZeroGlitchX/ts-NES/releases/latest/download/ts-NES.html)

To build from source with Node.js 22, run these commands from the project root.

```bash
npm ci
npm run build
```

Each `npm run build` produces two self-contained files.

- **Handheld app.** Open `dist/app/index.html` directly in a browser or upload it to a static host. It includes the emulator, audio worklet, CSS, font, artwork, and icon. Click **Load ROM** or drop a local `.nes` file on the console. Hosted audio requires HTTPS or localhost.
- **8-Bit Age Play page.** Copy `ts-nes-app/nes.min.js` from this build over `public/ts-nes-app/nes.min.js` in 8-Bit Age. This minified module includes the audio worklet. The Play page supplies the controls and calls the module’s `mountConsole()` export.

To rebuild only the Play module, run `npm run build:play`. You can also pass a destination filename to update a local 8-Bit Age checkout directly, for example `npm run build:play -- /var/www/html/8bitage/public/ts-nes-app/nes.min.js`.

For development, run `npm run watch` to recompile the TypeScript modules on save and `python3 -m http.server 8080` in another terminal. Open [nes.htm](http://localhost:8080/nes.htm). The development overlay loads `roms/Gauntlet.nes` if you supply that file. Run `npm run build` again to refresh both files.

The public TypeScript entry point is `src/index.ts`. JavaScript consumers can import the compiled API from `dist/src/index.js` after building.

`npm run typecheck` checks the full port. `npm test` builds it and runs the Node regression suite, including a reference trace for all 256 opcodes, mapper boot and restore checks, and version 3 slot compatibility. The tests generate their own cartridges. To measure ROM parsing and headless frame execution on your machine, run `npm run bench -- "path/to/game.nes"` with the same ROM on each build.

The build uses whole-program compilation so the CPU flags, register names, bus addresses and addressing modes inline as constants. Class fields use assignment semantics to preserve the original hardware initialization order.

### Standby artwork

Edit the 256 × 240 [PNG master](assets/standby.png) and export [standby.webp](assets/standby.webp) at the same dimensions. You can choose your own compression in an image editor. For a lossless export, `npm run build:art` uses ImageMagick 7 with WebP support. It checks the dimensions and pixels before replacing the WebP.

Run `npm run build` to embed your WebP unchanged in the handheld page. The Play module uses the host page’s artwork.

## Controls

| Action       | Keyboard           | XBox Gamepad    | PS5 Gamepad |
| ------------ | ------------------ | --------------- | ----------- |
| D-Pad        | Arrow Keys         | D‑Pad           | D-Pad       |
| Button A     | A or Q             | A               | X           |
| Button B     | S or O             | B               | Circle      |
| Start        | Enter              | Start           | Options     |
| Select       | Tab                | Back            | Create      |
| Fast Forward | F (hold)           | —               | —           |

The handheld stays upright with the controls below the screen, even when you rotate your phone. The menu sits to the right on wide screens and below the handheld on narrow screens. Use the sun or moon to switch page themes. The console and game colors stay the same. The browser remembers this choice separately from ts-GBC.

The menu shows the loaded cartridge and mapper. **Pause** stops video and audio until you resume. **Eject** returns to standby and clears the in-memory quick save. Numbered saves stay in browser storage. Choose a slot in the **State** row, then use **Save** or **Load**. Select one or more audio channels to hear them in isolation, then press **Mix** to hear all channels again. Open **Controls** for both players’ keyboard mappings and shortcuts.

The speaker button toggles **Mute** without moving the volume slider. Adjusting the slider restores sound. Under **Display**, choose **Pixel** for sharp edges, **Smooth** for blended pixels or **CRT** for scanlines and shading. These filters affect only the displayed picture.

The handheld’s D-pad, A/B, Start, and Select buttons control player one with touch or mouse. The game screen takes keyboard focus after a cartridge loads. Press Escape to return to the page controls. Gamepad support is automatic via the Gamepad API. The key labels light up for player one as you use the keyboard, handheld buttons or gamepad.

### Gamepad setup

Press a button on each controller, then open **Gamepad → Set up**. Setup pauses a running game. Select **Player 1** or **Player 2** and choose a controller. **Automatic** assigns the first available pad to each open port. A pinned port waits for its controller to reconnect.

The monitor shows the button or axis the browser reports. Choose a slot and press a control to remap it. An occupied input trades places with the old assignment. **Test buttons** walks through the controls one at a time. Release each one before the next, use **Back** to retry or **Skip** for a missing shoulder, then **Apply** to accept the draft. You can assign a shoulder manually to any console button.

**Done** returns to the game. The browser remembers assignments by controller profile when storage is available. **Restore defaults** resets the current profile.

## Inside ts-NES

![The NES CPU and picture unit access the cartridge through separate buses. The browser presents frames, plays audio and stores save states.](assets/nes-architecture.svg)

The CPU reads program banks while the picture processing unit fetches tile data. A cartridge mapper can react to both. The [technical reference](docs/TECHNICAL.md#frame-execution-and-timing) follows one frame through the two buses.

## Project Structure

```
├── nes.htm                     # Main HTML interface
├── nes.css                     # Portable console shell and controls
├── dist/app/index.html         # Self-contained browser release
├── ts-nes-app/nes.min.js       # Drop-in module for the 8-Bit Age Play page
├── dist/src/                   # Compiled modules, declarations and source maps
├── debug/
│   ├── debug.ts                # Debug snapshot module (F9)
│   └── ...
└── src/
    ├── index.ts                # Module exports entry point
    ├── nes.ts                  # Emulator orchestrator
    ├── types.ts                # Hardware and host interfaces
    ├── audio-worklet.ts        # Audio rendering thread
    ├── nes-init.ts             # Standalone page startup
    ├── padSetup.ts             # Device selection, live monitor and guided test
    ├── padBindings.ts          # Port assignment and per-controller mappings
    ├── nes-input.ts            # Merge keyboard, gamepad and handheld buttons
    ├── nes-console.ts          # Canvas, audio, input, and embeddable console
    ├── nes-save-states.ts      # Save state system
    ├── cpu.ts                  # 6502 CPU emulation
    ├── ppu.ts                  # Picture Processing Unit (renderer)
    ├── apu.ts                  # Audio Processing Unit (APU)
    ├── rom.ts                  # iNES ROM parser
    ├── controller.ts           # Input handling
    ├── compatibility.ts        # ROM compatibility database
    ├── palette-table.ts        # NES color palettes
    ├── utils.ts                # Shared utilities
    └── mappers/
        ├── mapper-base.ts      # Base class (capability interface)
        ├── mapper000.ts        # NROM
        ├── mapper001.ts        # MMC1
        ├── mapper002.ts        # UNROM
        ├── mapper003.ts        # CNROM
        ├── mapper004.ts        # MMC3
        ├── mapper005.ts        # MMC5
        ├── mapper006.ts        # MMC6 (Mapper 4, submapper 1)
        ├── mapper007.ts        # AxROM
        ├── mapper009.ts        # MMC2
        ├── mapper010.ts        # MMC4
        ├── mapper011.ts        # Color Dreams
        ├── mapper021.ts        # VRC2 / VRC4
        ├── mapper025.ts        # VRC2 / VRC4
        ├── mapper034.ts        # BNROM / NINA-001
        ├── mapper047.ts        # NES-QJ
        ├── mapper066.ts        # GxROM
        ├── mapper069.ts        # Sunsoft FME-7 / 5B
        ├── mapper079.ts        # NINA-03 / NINA-06
        ├── ...
        └── mapper-factory.ts   # Mapper instantiation factory
```

## Supported Mappers

| Mapper | Status | Notes |
| ------ | :----: | ----- |
| NROM (0) | ✅ | Baseline discrete mapper |
| MMC1 (1) | ✅ | Shift-register control + PRG/CHR banking |
| UxROM (2) | ✅ | PRG banking |
| CNROM (3) | ✅ | CHR banking |
| MMC3 (4) | ✅ | A12-driven IRQs |
| MMC6 (4, submapper 1) | ✅ | MMC3-derived with MMC6 WRAM behavior |
| MMC5 (5) | ✅ | ExRAM + split-screen + extended banking |
| AxROM (7) | ✅ | PRG banking + one-screen mirroring |
| MMC2 (9) | ✅ | CHR latch timing (e.g. Punch-Out!!) |
| MMC4 (10) | ✅ | MMC2-style dual latch behavior |
| Color Dreams (11, 144) | ✅ | Shared banking with the *Death Race* bit-0 bus conflict on mapper 144 |
| VRC2 / VRC4 (21) | ✅ | Variant address-line handling |
| VRC2 / VRC4 (25) | ✅ | Variant address-line handling + IRQ |
| Mapper 34 (BNROM + NINA-001/002) | ✅ | NES 2.0 submapper-aware merged implementation |
| NES-QJ (47) | ✅ | MMC3-derived extension |
| GxROM (66) | ✅ | PRG/CHR banking |
| Sunsoft FME-7 / 5B (69) | ✅ | PRG/CHR banking + IRQ + expansion audio |
| NINA-03 / NINA-06 (79) | ✅ | PRG/CHR banking |

Notes:
- Mapper 206 (`DxROM`) is identified by `ROM` metadata, but is **not** currently implemented in the mapper factory.
- MMC6 is implemented via mapper 4 + submapper 1 (not standalone mapper ID 6 in factory dispatch).

## Design Philosophy

This emulator keeps CPU and PPU behavior mapper-agnostic. Mapper-specific behavior is isolated in mapper modules.

Core rules:

* Each mapper is a modular hardware-like component in its own file.
* Timing-sensitive paths use explicit capability flags (`hasVramAddressHook`, `hasScanlineIrq`, etc.).
* CPU/PPU call the standardized mapper hook surface (`ppuRead`, `ppuWrite`, `notifyVramAddressChange`, `processCpuClock`, etc.) without mapper-ID branching.

This approach reduces cross-mapper regressions and makes incremental mapper additions straightforward.

For register behavior and timing, see the [technical reference](docs/TECHNICAL.md). The implementation notes explain [open-bus behavior](docs/IMPLEMENTATION_NOTES.md#open-bus-and-partial-register-reads) and [performance decisions](docs/IMPLEMENTATION_NOTES.md#22-performance-decisions).

## Development Notes

### Audio System

The emulator uses an **AudioWorklet-based** audio system:

- Runs on a dedicated audio thread for glitch-free playback
- Audio samples are batched and sent to the worklet to minimize postMessage overhead
- Expansion audio sources are mixed into the APU output path

### Save States

- **F5** - Quick save (in-memory)
- **F8** - Quick load (in-memory)
- **Shift + 1..9** - Save to slot 1..9
- **1..9** - Load from slot 1..9
- Persistent save files are strict **version 3** only (older versions are intentionally rejected)

### Debugging

The debug module (`debug/debug.ts`) provides Mesen-comparable state dumps:

- **F9** - Request snapshot at scanline 241 (VBlank start)
- Outputs PPU registers, nametables, palette, OAM, scroll state
- MMC5 games include full mapper state + audio registers
- Console access: `nesDebug.outputAll()` or `nesDebug.targetScanline = 100`

See [docs/DEBUG_INTEGRATION.md](docs/DEBUG_INTEGRATION.md) for full documentation.

## Credits

This emulator is inspired by other JavaScript NES emulators, and is coded to behave like console reference emulators. The CPU, PPU, APU, and mappers are modular and designed to behave like NES hardware components.

Contributed by **ZeroGlitchX** and an assortment of AI friends.

AI Coding Assistance:
- **[Claude Code](https://claude.com/)**
- **[ChatGPT/Codex](https://chatgpt.com/)**
- **[Gemini Pro 3](https://gemini.google.com/)**

### Additional Credits

Thanks to the creators of various reference emulators. Extremely valuable for the mapper conversions from C++ to JavaScript. Most notably:

#### Primary Reference Emulators

- **[Mesen](https://github.com/SourMesen/Mesen2)**
- **[Higan](https://github.com/higan-emu/higan)**
- **[JSNES](https://github.com/bfirsh/jsnes)**
- **[WebNES](https://github.com/peteward44/WebNES)**

And a special thanks to **[AccuracyCoin](https://github.com/100thCoin/AccuracyCoin/tree/main)**, which assisted greatly with game compatibility through accuracy testing and accuracy implementation.

## Compatibility Notes

If you want to make improvements, start with [the technical reference](docs/TECHNICAL.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## License

This project is licensed under the MIT license.

## Legal

This emulator does not include any copyrighted ROM files. You must provide your own legally obtained ROM dumps to use with this emulator.
