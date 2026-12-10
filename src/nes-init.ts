import { Controller } from './controller.js';
import { mountConsole, nes } from './nes-console.js';

export { nes, pause, resume, setVolume } from './nes-console.js';

const padButtons: Record<string, number> = {
  up: Controller.BUTTON_UP, down: Controller.BUTTON_DOWN,
  left: Controller.BUTTON_LEFT, right: Controller.BUTTON_RIGHT,
  a: Controller.BUTTON_A, b: Controller.BUTTON_B,
  select: Controller.BUTTON_SELECT, start: Controller.BUTTON_START,
};

function bindPad(button: HTMLButtonElement, code: number) {
  const held = new Set<number | string>();
  function press(input: number | string) {
    if (!held.size) {
      nes.buttonDown(1, code);
      button.classList.add('held');
    }
    held.add(input);
  }
  function release(input: number | string) {
    if (held.delete(input) && !held.size) {
      nes.buttonUp(1, code);
      button.classList.remove('held');
    }
  }
  button.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    button.setPointerCapture(e.pointerId);
    press(e.pointerId);
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    button.addEventListener(event, e => release(e.pointerId));
  }
  button.addEventListener('contextmenu', e => e.preventDefault());
  button.addEventListener('keydown', e => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      press(e.key);
    }
  });
  button.addEventListener('keyup', e => release(e.key));
  button.addEventListener('click', e => {
    if (e.detail === 0 && !held.size) {
      // Assistive technologies can activate a button without pointer or key events.
      press('activate');
      window.setTimeout(() => release('activate'), 80);
    }
  });
  const releaseAll = () => { for (const input of held) release(input); };
  button.addEventListener('blur', releaseAll);
  window.addEventListener('blur', releaseAll);
}

function startPage() {
  mountConsole();
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-pad]')) {
    const code = padButtons[button.dataset.pad ?? ''];
    if (code !== undefined) bindPad(button, code);
  }
  const guide = document.querySelector<HTMLDialogElement>('#control-guide');
  document.getElementById('show-controls')?.addEventListener('click', () => guide?.showModal());
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', startPage, { once: true });
} else {
  startPage();
}
