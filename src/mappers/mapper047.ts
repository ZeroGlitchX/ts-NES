// Mapper 047: (MMC3_47 / NES-QJ)
//
// Features:
//  - Extends MMC3 banking and IRQs with a shared outer PRG/CHR block selector.
//  - Writes to $6000-$7FFF select the 128 KiB block when work RAM writes are enabled.
//  - MMC3 PRG and CHR bank numbers select pages within that block.
//
// References:
//  - https://wiki.nesdev.com/w/index.php/MMC3_47

import Mapper004 from "./mapper004.js";

export default class Mapper047 extends Mapper004 {
  declare _selectedBlock: number;

  registerStartAddress() {
    return 0x6000;
  }

  registerEndAddress() {
    return 0xFFFF;
  }

  selectChrPage(slot: number, page: number, memoryType: number = this.ChrMemoryType.Default) {
    let mappedPage = page & 0x7F;
    if ((this._selectedBlock | 0) === 1) {
      mappedPage |= 0x80;
    }
    return super.selectChrPage(slot, mappedPage, memoryType);
  }

  selectPrgPage(slot: number, page: number, memoryType: number = this.PrgMemoryType.PrgRom) {
    let mappedPage = page & 0x0F;
    if ((this._selectedBlock | 0) === 1) {
      mappedPage |= 0x10;
    }
    return super.selectPrgPage(slot, mappedPage, memoryType);
  }

  initMapper() {
    super.initMapper();
    this._selectedBlock = 0;
    this._updateState();
  }

  reset(softReset = false) {
    super.reset(softReset);
    this._selectedBlock = 0;
    this._updateState();
  }

  writeRegister(addr: number, value: number) {
    const address = addr & 0xFFFF;
    const writeValue = value & 0xFF;

    if (address < 0x8000) {
      if (this._canWriteToWorkRam()) {
        this._selectedBlock = writeValue & 0x01;
        this._updateState();
      }
      return;
    }

    super.writeRegister(address, writeValue);
  }

  toJSON() {
    return {
      ...super.toJSON(),
      mapper047: {
        selectedBlock: this._selectedBlock | 0,
      },
    };
  }

  fromJSON(state: ReturnType<Mapper047["toJSON"]>) {
    super.fromJSON(state);
    this._selectedBlock = (state && state.mapper047 && state.mapper047.selectedBlock) ?? 0;
    this._selectedBlock &= 0x01;
    this._updateState();
  }
}
