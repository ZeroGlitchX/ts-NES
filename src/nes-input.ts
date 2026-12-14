import type { Controller } from './controller.js';

// A key, on-screen button and gamepad can all hold the same NES button.
// Release it only when the last source lets go.
export class PlayerInput {
  private readonly sources = new Map<number | string, number>();
  private held = 0;
  onChange?: (mask: number) => void;

  constructor(private readonly controller: Controller) {}

  set(source: number | string, mask: number) {
    if ((this.sources.get(source) ?? 0) === mask) return;
    if (mask) this.sources.set(source, mask);
    else this.sources.delete(source);
    let next = 0;
    for (const buttons of this.sources.values()) next |= buttons;
    this.apply(next);
  }

  clear() {
    this.sources.clear();
    this.apply(0);
  }

  private apply(next: number) {
    if (next === this.held) return;
    const before = this.controller.currentState;
    const released = this.held & ~next;
    for (let i = 0; i < 8; i++) {
      if (released & (1 << i)) this.controller.buttonUp(i);
    }
    // Preserve the controller's opposite-direction rule. Restore an older
    // held direction if its opposing key was just released.
    for (let i = 0; i < 8; i++) {
      const bit = 1 << i;
      if (!(next & bit)) continue;
      const opposite = ~this.controller._getDuplicateMask(i);
      if (!(this.held & bit) || (released & opposite)) this.controller.buttonDown(i);
    }
    this.held = next;
    if (before !== this.controller.currentState) this.onChange?.(this.controller.currentState);
  }
}
