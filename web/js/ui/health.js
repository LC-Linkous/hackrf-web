// health.js — the bridge's signal health, in words. The numbers and the verdict
// are sdr_dsp's; nothing is measured here.
// SPDX-License-Identifier: GPL-2.0-only

const LOW = 20;         // of 128: below this, the converter's own steps drown weak signals

/** h: a `health` event. Returns { level: 'ok' | 'warn' | 'bad', title, text }. */
export function describeHealth(h) {
  const peak = Math.round(h.adc_counts ?? 0), clipped = 100 * (h.clip_fraction || 0);
  if (h.verdict === 'clipping') return { level: 'bad', title: 'Too much gain', text: `${clipped.toFixed(clipped < 1 ? 2 : 0)}% of the samples are cut off, which shows as signals that aren't there. Lower VGA first, then LNA.` };
  // With hardly any signal the board's own DC offset is all that is left, so a "stuck" verdict means the same.
  if (peak < LOW) return { level: 'warn', title: 'Too little gain', text: `The signal uses ${peak} of 128 steps. Raise LNA first, then VGA, or check the antenna.` };
  if (h.verdict === 'stuck_dc') return { level: 'warn', title: 'Mostly DC', text: 'The offset in the centre is stronger than everything else together. Try other gains, or tune a little to the side.' };
  if (h.verdict !== 'ok') return { level: 'warn', title: 'Something is off', text: (h.reasons || []).join(' ') };
  return { level: 'ok', title: 'Good level', text: `Peaks reach ${peak} of 128 steps.` };
}

/** a: settings.auto_gain after a start. amp: whether the amplifier is on. */
export function describeAutoGain(a, amp) {
  if (a.status === 'nothing') return 'Auto gain found nothing that stands out here, so your gains stay as they were.';
  if (a.status === 'too_weak') return `Auto gain chose LNA ${a.lna} and VGA ${a.vga}. The signal is weak even so.`;
  if (a.status === 'clipping') return `Even with the least gain the signal is too strong. ${amp ? 'Turn the RF amplifier off' : 'Use an attenuator or a smaller antenna'}.`;
  return `Auto gain chose LNA ${a.lna} and VGA ${a.vga}, after ${a.tries} tries.`;
}
