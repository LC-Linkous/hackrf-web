// transmit.js — the Transmit tab.
// SPDX-License-Identifier: GPL-2.0-only
import { LIMITS } from '../device/models.js';
import { fmtHzExact } from '../sa.js';
import { settings } from '../ui/settings.js';
import { con } from './parts.js';
import { cancelled } from './session.js';
import { $, OLD_BRIDGE, state } from './state.js';
import { fault, refreshSessionUi } from './view.js';

/** What this tab and the top bar say about transmitting. */
export function refreshTransmit() {
  const on = !!state.rf, run = state.session.state !== 'idle', onAir = state.session.state === 'tx', txOk = on && state.rf.txOn, txCan = on && state.rf.canTx; $('txEnable').disabled = !txCan;
  $('txEnable').checked = txOk; $('txBtn').disabled = !txOk || (run && !onAir);
  $('txBtn').textContent = onAir ? 'Stop transmitting' : 'Transmit tone…'; $('txBtn').classList.toggle('running', onAir);
  $('transmitTab').classList.toggle('on', onAir);
  $('txBadge').hidden = !onAir; $('txState').className = 'badge' + (onAir ? ' onair' : txOk ? ' warn' : ''); $('txState').textContent = onAir ? 'on air' : txOk ? 'enabled' : on && !txCan ? 'not available' : 'locked';
  $('txWhy').textContent = !on ? 'Connect to a bridge first.' : txCan ? '' : state.demo ? 'The demo cannot transmit.' : state.hello?.tx_unlock === undefined ? OLD_BRIDGE : 'This bridge was started with --no-tx, or runs on macOS.';
}
async function enableTx() {
  const rf = state.rf, on = $('txEnable').checked; if (!rf) return;
  try { await rf.txEnable(on); } catch (e) { fault(e.message); }
  refreshSessionUi();
}
async function transmitTone() {
  const rf = state.rf; if (!rf || !rf.txOn) return;
  if (state.session.state === 'tx') { try { await rf.txStop(); } catch (e) { con.err(e.message); $('txStatus').textContent = e.message; } return; }
  const freq = parseFloat($('txFreq').value) * 1e6, duration = parseFloat($('txDur').value), most = state.hello?.tx_max_seconds || 30, txvga = +$('txvga').value, amplitude = +$('txAmpl').value, amp = $('txAmp').checked;
  if (!(freq >= LIMITS.freqMin && freq <= LIMITS.freqMax)) { $('txStatus').textContent = `Set a frequency from ${fmtHzExact(LIMITS.freqMin)} to ${fmtHzExact(LIMITS.freqMax)}.`; return; }
  if (!(duration > 0 && duration <= most)) { $('txStatus').textContent = `Set a duration of at most ${most} s.`; return; }
  if (!confirm(`Transmit a test tone?\n\n${fmtHzExact(freq)} for at most ${duration} s\nTX VGA ${txvga} dB, DAC amplitude ${amplitude}/127, amplifier ${amp ? 'ON (+14 dB)' : 'off'}\n\nMake sure the antenna port is connected to a dummy load or an antenna you are allowed to use on this frequency. The page cannot check either.`)) return;
  try { $('txStatus').textContent = 'starting…'; await rf.txTone({ freq, duration, txvga, amplitude, amp, ppm: settings.ppm }); state.mine = state.session.state !== 'idle'; }
  catch (e) { if (cancelled(e)) $('txStatus').textContent = 'transmit ended'; else { fault(e.message); $('txStatus').textContent = `Transmit failed: ${e.message}`; } }
}

export function wire() {
  $('txvga').addEventListener('input', () => $('txvgaOut').textContent = $('txvga').value);
  $('txAmpl').addEventListener('input', () => $('txAmplOut').textContent = $('txAmpl').value);
  $('txBadge').addEventListener('click', () => state.rf?.txStop().catch(e => fault(e.message)));
  $('txEnable').addEventListener('change', enableTx);
  $('txBtn').addEventListener('click', transmitTone);
}
