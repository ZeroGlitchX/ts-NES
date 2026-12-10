// Mapper 4, submapper 1 (MMC6, HKROM)
//
// Features:
//  - Inherits MMC3 PRG/CHR banking and A12 IRQ behavior.
//  - The two halves of 1 KiB battery-backed RAM have separate access controls.
//
// References:
//  - https://wiki.nesdev.com/w/index.php/MMC6

import type { ROM } from "../rom.js";

import Mapper004 from "./mapper004.js";

export default class Mapper006 extends Mapper004 {
  constructor(cartridge: ROM) {
    const cart = cartridge || {};

    // MMC6 boards are battery-backed in practice (StarTropics / Zoda's Revenge).
    // Force battery on for legacy/inaccurate headers so 1KB save RAM is allocated.
    cart.batteryRam = true;

    super(cart);
  }

  _isMmc6() {
    return true;
  }

  // Prefer mapper-defined MMC6 RAM size even when NES 2.0 header RAM fields are wrong.
  forceSaveRamSize() {
    return true;
  }
}
