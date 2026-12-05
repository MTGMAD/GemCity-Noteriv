/**
 * Wakes suspended OS / PipeWire / PulseAudio / Bluetooth / HDMI audio sinks with a short
 * silent Web Audio pulse before starting playback, preventing the first 1–2 words from
 * being clipped on cold start. Completely independent of HTMLAudioElement so GStreamer
 * playback and playbackRate are never affected.
 */

const IDLE_THRESHOLD_MS = 2500;
const SILENT_PULSE_SEC = 0.55;
const WAKE_DELAY_MS = 320;

type AudioContextCtor = typeof AudioContext;

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof AudioContext !== 'undefined') return AudioContext;
  if (typeof window !== 'undefined') {
    const win = window as unknown as { webkitAudioContext?: AudioContextCtor };
    if (typeof win.webkitAudioContext === 'function') return win.webkitAudioContext;
  }
  return null;
}

let sharedWakeCtx: AudioContext | null = null;
let suspendTimer: number | null = null;
let lastAudioActiveAt = 0;

/** Record that audio is actively playing (or just finished/paused), keeping the sink marked warm. */
export function markAudioActive(): void {
  lastAudioActiveAt = Date.now();
}

/** True when the OS audio sink has been idle long enough that it may have suspended. */
export function needsAudioWake(): boolean {
  if (!getAudioContextCtor() || typeof window === 'undefined') {
    return false;
  }
  return lastAudioActiveAt === 0 || Date.now() - lastAudioActiveAt >= IDLE_THRESHOLD_MS;
}

/**
 * If the system audio output has been idle for >2.5s, emit a brief sub-audible pulse on an
 * independent AudioContext and wait ~320ms for the hardware/PipeWire/Bluetooth/HDMI sink to wake
 * while keeping the pulse overlapping playback start. Resolves immediately (0ms) when the sink is
 * already warm or AudioContext is unavailable.
 */
export async function wakeAudioOutput(): Promise<void> {
  const Ctor = getAudioContextCtor();
  if (!Ctor || !needsAudioWake()) {
    markAudioActive();
    return;
  }

  try {
    if (suspendTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(suspendTimer);
      suspendTimer = null;
    }
    if (!sharedWakeCtx || sharedWakeCtx.state === 'closed') {
      sharedWakeCtx = new Ctor();
    }
    if (sharedWakeCtx.state === 'suspended') {
      await Promise.race([
        sharedWakeCtx.resume(),
        new Promise<void>((resolve) => window.setTimeout(resolve, 400)),
      ]);
    }

    const sampleRate = sharedWakeCtx.sampleRate || 44100;
    const frames = Math.max(1, Math.round(sampleRate * SILENT_PULSE_SEC));
    const buffer = sharedWakeCtx.createBuffer(1, frames, sampleRate);
    // Tiny -90 dBFS (1 LSB) dither prevents digital HDMI/Bluetooth sinks from ignoring all-zero silence.
    if (typeof buffer.getChannelData === 'function') {
      const ch = buffer.getChannelData(0);
      for (let i = 0; i < ch.length; i++) {
        ch[i] = (i & 1) === 0 ? 0.00003 : -0.00003;
      }
    }
    const source = sharedWakeCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(sharedWakeCtx.destination);
    source.start();

    // Release the WebAudio thread right after the pulse finishes so it never contends with GStreamer.
    const ctxRef = sharedWakeCtx;
    suspendTimer = window.setTimeout(() => {
      suspendTimer = null;
      if (ctxRef === sharedWakeCtx && ctxRef.state === 'running' && typeof ctxRef.suspend === 'function') {
        void ctxRef.suspend().catch(() => undefined);
      }
    }, Math.round(SILENT_PULSE_SEC * 1000) + 120);

    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, WAKE_DELAY_MS);
    });
  } catch {
    // Never block playback if Web Audio is restricted or unavailable
  }

  markAudioActive();
}

/** Close the shared wake AudioContext when the plugin unloads. */
export function disposeAudioWake(): void {
  if (suspendTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(suspendTimer);
    suspendTimer = null;
  }
  if (sharedWakeCtx && sharedWakeCtx.state !== 'closed') {
    void sharedWakeCtx.close().catch(() => undefined);
  }
  sharedWakeCtx = null;
  lastAudioActiveAt = 0;
}
