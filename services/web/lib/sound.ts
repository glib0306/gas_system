/**
 * Alarm tones (SDD 12.2) with the Web Audio API, so no sound files are
 * needed.
 *
 * Browsers block sound until the user clicks or presses a key on the page.
 * After a reload, an operator console would otherwise show a new alarm with
 * no horn and no sign that the horn is off. So the audio context is created
 * at start, its state is published (the page frame shows a banner while it is
 * blocked), and the first click or key press anywhere turns it on. Control
 * room PCs should also allow autoplay for this site by browser policy
 * (README, "Web client").
 */
let ctx: AudioContext | undefined;
let repeatTimer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

const notify = () => {
  for (const l of listeners) l();
};

/** Creates the audio context and the unlock listeners. Safe to call more than once. */
export function initSound(): void {
  if (ctx !== undefined || typeof window === 'undefined' || typeof AudioContext === 'undefined') return;
  try {
    ctx = new AudioContext();
  } catch {
    return;
  }
  ctx.onstatechange = notify;
  const unlock = () => {
    if (ctx?.state === 'suspended') void ctx.resume().catch(() => {});
  };
  window.addEventListener('pointerdown', unlock, true);
  window.addEventListener('keydown', unlock, true);
  notify();
}

/** True while the browser keeps sound off. */
export const soundBlocked = (): boolean => ctx !== undefined && ctx.state !== 'running';

/** For useSyncExternalStore. */
export function subscribeSound(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function tone(freq: number, ms: number): void {
  if (ctx === undefined) initSound();
  if (ctx === undefined || ctx.state !== 'running') return;
  try {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'square';
    osc.frequency.value = freq;
    gain.gain.value = 0.08;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + ms / 1000);
  } catch {
    // No audio device; the screen still flashes.
  }
}

/** Repeating two-tone horn, for unacknowledged CRITICAL and HIGH alarms. */
export function setHorn(on: boolean): void {
  if (on && repeatTimer === undefined) {
    const beep = () => {
      tone(880, 250);
      setTimeout(() => tone(660, 250), 300);
    };
    beep();
    repeatTimer = setInterval(beep, 1000);
  } else if (!on && repeatTimer !== undefined) {
    clearInterval(repeatTimer);
    repeatTimer = undefined;
  }
}

/** Single tone, for a new MEDIUM alarm. */
export function chime(): void {
  tone(740, 400);
}
