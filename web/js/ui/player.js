// player.js — plays the sound the bridge sends, a tenth of a second at a time.
// SPDX-License-Identifier: GPL-2.0-only

const AHEAD = 0.25;       // seconds kept in hand, for when a piece comes late
const TOO_FAR = 1.0;      // more than this waiting: the sound has fallen behind the plot

/** When a piece should start: straight after the last one, unless that has run out or run away. */
export const startAt = (now, next) => next < now + 0.02 || next > now + TOO_FAR ? now + AHEAD : next;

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
      const buf = ctx.createBuffer(1, frame.count, frame.sample_rate), to = buf.getChannelData(0), pcm = frame.pcm;
      for (let i = 0; i < frame.count; i++) to[i] = pcm[i] / 32768;
      const src = ctx.createBufferSource(); src.buffer = buf; src.connect(gain);
      next = startAt(ctx.currentTime, next); src.start(next); next += buf.duration;
    },
    stop() { next = 0; ctx?.suspend(); },
    /** v: 0 to 1, as on the slider. Squared, because that is closer to how loud it sounds. */
    set volume(v) { volume = v * v; if (gain) gain.gain.value = volume; },
  };
}
