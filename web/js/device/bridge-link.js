// bridge-link.js — WebSocket client for the hackrf-web bridge (PROTOCOL.md).
// SPDX-License-Identifier: GPL-2.0-only
//
// Calls are JSON { id, method, params } → { id, result | error }; events are
// { event, data }; spectrum and IQ frames arrive as binary (uint32 header
// length + JSON header + payload) and are decoded here into typed arrays.

export function parseBinaryFrame(buf) {
  const dv = new DataView(buf), hl = dv.getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hl)));
  const body = buf.slice(4 + hl);
  if (head.kind === 'spectrum') head.level = new Float32Array(body);
  else if (head.kind === 'iq') head.iq = new Int8Array(body);
  else if (head.kind === 'audio') head.pcm = new Int16Array(body);
  else if (head.kind === 'zoom') { head.level = new Float32Array(body, 0, head.points); head.wavePoints = new Float32Array(body, 4 * head.points); }
  else head.payload = new Uint8Array(body);
  return head;
}

/** The bridge only ever listens on this computer, so nothing else is worth connecting to. */
export const isLoopback = addr => /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(addr);
// Long, because Chrome asks the person's permission first and waits for the answer.
const OPEN_TIMEOUT = 30000;

export class BridgeLink {
  constructor() {
    this.ws = null; this.nextId = 1; this.pending = new Map();
    this.onEvent = null;      // (name, data)
    this.onFrame = null;      // (frame) — spectrum or iq
    this.onTx = null;         // (text) for the console
    this.onRx = null;         // (text) for the console
    this.onClose = null;
    this.file = null;         // the piece of a recording that record.read sent last
    this.hello = null; this.addr = ''; this.closed = false;
  }
  info() { return `ws://${this.addr}`; }

  open(addr, token) {
    this.addr = addr;
    return new Promise((res, rej) => {
      let ws;
      try { ws = new WebSocket(`ws://${addr}/?token=${encodeURIComponent(token)}`); } catch (e) { rej(e); return; }
      this.ws = ws; ws.binaryType = 'arraybuffer';
      const timer = setTimeout(() => { this.closed = true; ws.close(); rej(new Error(`no reply from the bridge in ${OPEN_TIMEOUT / 1000} s — is hackrf-web running?`)); }, OPEN_TIMEOUT);
      ws.onerror = () => {};
      ws.onclose = ev => { clearTimeout(timer); if (!this.hello) rej(new Error(this.closed ? 'cancelled' : globalThis.isSecureContext === false ? 'this page came over plain http from another computer, and Chrome and Edge only let https pages reach the bridge. Start the bridge without --page to use your own copy' : ev.code === 1006 ? `the bridge is not running at that address, the token is wrong, or the bridge was not told to accept this page${/^(127\.0\.0\.1|localhost)$/.test(location.hostname) ? '' : ` (start it with --page ${location.origin}${location.pathname})`}` : `bridge closed the connection (${ev.code})`)); for (const p of this.pending.values()) p.rej(new Error('bridge disconnected')); this.pending.clear(); if (this.hello && this.onClose && !this.closed) this.onClose(ev); };
      ws.onmessage = ev => {
        if (ev.data instanceof ArrayBuffer) { const f = parseBinaryFrame(ev.data); if (f.kind === 'file') this.file = f; else if (this.onFrame) this.onFrame(f); return; }
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.event) {
          if (m.event === 'hello' && !this.hello) { this.hello = m.data; clearTimeout(timer); res(m.data); }
          if (this.onEvent) this.onEvent(m.event, m.data);
          return;
        }
        const p = this.pending.get(m.id); if (!p) return; this.pending.delete(m.id);
        if (m.error) { const e = new Error(m.error.message); e.code = m.error.code; e.detail = m.error.detail; if (this.onRx) this.onRx(`✗ ${p.method}: ${m.error.code} — ${m.error.message}`); p.rej(e); }
        else { if (this.onRx && !p.quiet) this.onRx(`${p.method} → ${summarize(m.result)}`); p.res(m.result); }
      };
    });
  }
  call(method, params = {}, { quiet = false } = {}) {
    if (!this.ws || this.ws.readyState !== 1) return Promise.reject(new Error('not connected to the bridge'));
    const id = this.nextId++;
    if (this.onTx && !quiet) this.onTx(`${method} ${JSON.stringify(params)}`);
    return new Promise((res, rej) => { this.pending.set(id, { res, rej, method, quiet }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  close() { this.closed = true; try { this.ws?.close(); } catch {} }
}

function summarize(r) {
  if (r == null) return 'ok';
  const s = JSON.stringify(r);
  return s.length > 160 ? s.slice(0, 157) + '…' : s;
}
