import { Controller } from './controller.js';
import { mountConsole, nes, pause, resume } from './nes-console.js';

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

function setupTheme() {
  const button = document.querySelector<HTMLButtonElement>('#theme-toggle')!;
  const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!;
  function apply(dark: boolean) {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    button.setAttribute('aria-pressed', String(dark));
    button.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
    themeColor.content = dark ? '#181a21' : '#ebeae6';
  }
  try { apply(localStorage.getItem('nes_theme') !== 'light'); } catch { /* Keep the page default. */ }
  button.addEventListener('click', event => {
    const dark = document.documentElement.dataset.theme !== 'dark';
    apply(dark);
    try { localStorage.setItem('nes_theme', dark ? 'dark' : 'light'); } catch { /* Session only. */ }
    if (event.detail && nes.rom) {
      document.querySelector<HTMLCanvasElement>('canvas[data-game-keys]')?.focus({ preventScroll: true });
    }
  });
}

function setupPanel() {
  const station = document.querySelector<HTMLElement>('.station')!;
  const screen = document.querySelector<HTMLCanvasElement>('#nes-canvas')!;
  const toggle = document.querySelector<HTMLButtonElement>('#pause-btn')!;
  const volume = document.querySelector<HTMLInputElement>('#volume')!;
  const level = document.querySelector<HTMLOutputElement>('#volume-level')!;

  function showVolume() {
    level.value = volume.value + '%';
    volume.style.setProperty('--level', level.value);
  }
  volume.addEventListener('input', showVolume);
  showVolume();

  // Only replace the displayed cartridge after a successful boot.
  mountConsole((running, cartridge) => {
    if (cartridge && nes.rom) {
      const title = document.getElementById('info-title')!;
      title.textContent = cartridge.replace(/\.nes$/i, '');
      title.title = cartridge;
      document.getElementById('metadata')!.textContent =
        'Mapper ' + nes.rom.mapperType + ' · ' + nes.rom.getPcbClass();
    }
    station.dataset.state = running ? 'running' : 'paused';
    document.getElementById('info-status')!.textContent = running ? 'Running' : 'Paused';
    toggle.querySelector('span')!.textContent = running ? 'Pause' : 'Resume';
    if (running) document.getElementById('gameContainer')!.scrollIntoView({ block: 'nearest' });
  });
  toggle.addEventListener('click', () => {
    if (station.dataset.state === 'running') {
      pause();
    } else {
      resume();
      screen.focus({ preventScroll: true });
    }
  });
}

function startPage() {
  setupTheme();
  setupPanel();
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
