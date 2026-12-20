/**
 * Sim trade sounds: short Web Audio cues (no files to load) plus an optional spoken line through the browser's
 * speech synthesis ("Trade won, plus 25 dollars"). Paper only — these mark simulated fills and exits.
 *
 *  - win      rising three-note chime         - loss     falling two-note tone
 *  - fill     bright double blip               - place    soft single blip (pending order placed)
 *  - be       two even notes (stop to BE)      - part     rising pair (partial profit taken)
 *  - cancel   low click                        - move     tiny tick (a line dragged on the chart)
 *  - warn     buzz (a refused move / blocked entry)
 */
export type SimCue = 'win' | 'loss' | 'flat' | 'fill' | 'place' | 'be' | 'part' | 'cancel' | 'move' | 'warn' | 'trail';

export interface SimSoundCfg {
  sound: boolean;
  voice: boolean;
  /** 0–1. */
  vol: number;
}

let ctx: AudioContext | undefined;
const audio = (): AudioContext | undefined => {
  if (ctx) return ctx;
  const C = (globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext ?? (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!C) return undefined;
  try {
    ctx = new C();
  } catch {
    return undefined;
  }
  return ctx;
};

/** Browsers start audio suspended until a click / key: call from any user gesture. */
export function unlockSimAudio(): void {
  const a = audio();
  if (a && a.state === 'suspended') void a.resume().catch(() => undefined);
}

type Note = [freq: number, startS: number, durS: number, type?: OscillatorType];
const CUES: Record<SimCue, Note[]> = {
  win: [
    [659.25, 0, 0.14, 'triangle'],
    [783.99, 0.11, 0.14, 'triangle'],
    [1046.5, 0.22, 0.32, 'triangle'],
  ],
  loss: [
    [392, 0, 0.2, 'sawtooth'],
    [261.63, 0.18, 0.38, 'sawtooth'],
  ],
  flat: [[523.25, 0, 0.18, 'sine']],
  fill: [
    [880, 0, 0.07, 'square'],
    [1174.66, 0.08, 0.09, 'square'],
  ],
  place: [[740, 0, 0.09, 'sine']],
  be: [
    [587.33, 0, 0.12, 'triangle'],
    [587.33, 0.14, 0.12, 'triangle'],
  ],
  part: [
    [698.46, 0, 0.1, 'triangle'],
    [932.33, 0.1, 0.18, 'triangle'],
  ],
  trail: [[1318.5, 0, 0.05, 'sine']],
  cancel: [[220, 0, 0.08, 'square']],
  move: [[1567.98, 0, 0.025, 'sine']],
  warn: [
    [155.56, 0, 0.12, 'square'],
    [155.56, 0.15, 0.12, 'square'],
  ],
};

/** Play a cue and (if on) say `speech`. Never throws. */
export function simCue(cue: SimCue, cfg: SimSoundCfg, speech?: string): void {
  if (cfg.sound) {
    const a = audio();
    if (a) {
      try {
        if (a.state === 'suspended') void a.resume().catch(() => undefined);
        const t0 = a.currentTime + 0.01;
        const vol = Math.max(0, Math.min(1, cfg.vol)) * (cue === 'loss' || cue === 'warn' ? 0.18 : 0.28);
        for (const [f, st, d, type] of CUES[cue]) {
          const o = a.createOscillator();
          const g = a.createGain();
          o.type = type ?? 'sine';
          o.frequency.value = f;
          g.gain.setValueAtTime(0.0001, t0 + st);
          g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t0 + st + 0.012);
          g.gain.exponentialRampToValueAtTime(0.0001, t0 + st + d);
          o.connect(g).connect(a.destination);
          o.start(t0 + st);
          o.stop(t0 + st + d + 0.03);
        }
      } catch {
        /* audio unavailable */
      }
    }
  }
  if (cfg.voice && speech) say(speech, cfg.vol);
}

function say(text: string, vol: number): void {
  const ss = (globalThis as unknown as { speechSynthesis?: SpeechSynthesis }).speechSynthesis;
  const U = (globalThis as unknown as { SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance }).SpeechSynthesisUtterance;
  if (!ss || !U) return;
  try {
    // Newest news wins: a fresh exit cuts off a line still being read.
    ss.cancel();
    const u = new U(text);
    u.rate = 1.05;
    u.volume = Math.max(0, Math.min(1, vol));
    const en = ss.getVoices().find((v) => /^en(-|_)/i.test(v.lang));
    if (en) u.voice = en;
    ss.speak(u);
  } catch {
    /* speech unavailable */
  }
}

/** "plus 25 dollars" / "minus 12 dollars 50" — money said the way a person says it. */
export function spokenUsd(v: number): string {
  if (!Number.isFinite(v)) return '';
  const a = Math.abs(v);
  const d = Math.floor(a + 1e-9);
  const c = Math.round((a - d) * 100);
  const sign = v > 0.004 ? 'plus ' : v < -0.004 ? 'minus ' : '';
  return `${sign}${d.toLocaleString('en-US')} dollar${d === 1 ? '' : 's'}${c ? ` ${c}` : ''}`;
}
