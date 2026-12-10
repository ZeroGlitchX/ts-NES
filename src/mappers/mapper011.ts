// Mapper 011: (Color Dreams)
//
// Features:
//  - PRG: switchable 32KB bank at $8000-$FFFF (low 4 bits)
//  - CHR: switchable 8KB bank at $0000-$1FFF (high 4 bits)
//  - Bus conflicts: enabled
//  - Mapper 144 variant: ROM LSB always wins conflict
//
// References:
//  - https://wiki.nesdev.com/w/index.php/Color_Dreams


import BaseMapper from "./mapper-base.js";

export default class Mapper011 extends BaseMapper {
  declare _reg: number;

  getPrgPageSize() {
    return 0x8000;
  }

  getChrPageSize() {
    return 0x2000;
  }

  hasBusConflicts() {
    return true;
  }

  _applyRegister(value: number) {
    const reg = value & 0xFF;
    this._reg = reg;

    this.SelectPrgPage(0, reg & 0x0F);
    this.SelectChrPage(0, (reg >> 4) & 0x0F);
  }

  initMapper() {
    this._applyRegister(0);
  }

  reset(softReset = false) {
    super.reset(softReset);
    this._applyRegister(0);
  }

  writeRegister(addr: number, value: number) {
    let writeValue = value & 0xFF;

    // Mesen mapper 144 quirk:
    // only ROM bit 0 always wins bus conflicts.
    if (this.cartridge && (this.cartridge.mapperType | 0) === 144) {
      writeValue |= this.readRam(addr & 0xFFFF) & 0x01;
    }

    this._applyRegister(writeValue);
  }

  toJSON() {
    return {
      ...super.toJSON(),
      mapper011: {
        reg: this._reg ?? 0,
      },
    };
  }

  fromJSON(state: ReturnType<Mapper011["toJSON"]>) {
    super.fromJSON(state);
    this._applyRegister((state && state.mapper011 && state.mapper011.reg) ?? 0);
  }
}
