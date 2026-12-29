// player.js — plays the sound the bridge sends, a tenth of a second at a time.
// SPDX-License-Identifier: GPL-2.0-only

const AHEAD = 0.25;       // seconds kept in hand, for when a piece comes late
const TOO_FAR = 1.0;      // more than this waiting: the sound has fallen behind the plot

/** When a piece should start: straight after the last one, or a little later if that has run out. null: leave it out, there is too much waiting. */
export const startAt = (now, next) => next > now + TOO_FAR ? null : next < now + 0.02 ? now + AHEAD : next;

export function createPlayer() {
  let ctx = null, gain = null, next = 0, volume = 0.7;
  return {
    /** Browsers allow sound only after a click, so call this from one. */
    start() {
      if (!ctx) { ctx = new AudioContext({ latencyHint: 'playback' }); gain = ctx.createGain(); gain.connect(ctx.destination); gain.gain.value = volume; }
      next = 0; return ctx.resume();
    },
    play(frame) {
      if (!ctx || !frame.count) return;
      const at = startAt(ctx.currentTime, next); if (at == null) return;
      const n = frame.channels || 1, buf = ctx.createBuffer(n, frame.count, frame.sample_rate), pcm = frame.pcm;
      for (let c = 0; c < n; c++) { const to = buf.getChannelData(c); for (let i = 0; i < frame.count; i++) to[i] = pcm[n * i + c] / 32768; }
      const src = ctx.createBufferSource(); src.buffer = buf; src.connect(gain);
      src.start(at); next = at + buf.duration;
    },
    stop() { next = 0; ctx?.suspend(); },
    /** v: 0 to 1, as on the slider. Squared, because that is closer to how loud it sounds. */
    set volume(v) { volume = v * v; if (gain) gain.gain.value = volume; },
  };
}
