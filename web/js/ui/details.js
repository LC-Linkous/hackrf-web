// details.js — what a file was made with, kept in the file: writing it into a CSV or a picture,
// and finding it again in whatever file somebody chooses. No screen in here.
// SPDX-License-Identifier: GPL-2.0-only

export const FORMAT = 'hackrf-web-details';
const MARK = '# hackrf-web details: ', KEY = 'hackrf-web:details', PNG = [137, 80, 78, 71, 13, 10, 26, 10];
const enc = new TextEncoder(), dec = new TextDecoder(), object = x => x && typeof x === 'object' && !Array.isArray(x);

/** A CSV with the details as its last line, where they are in nobody's way. pandas skips it with comment='#'. */
export const inCsv = (blob, details) => details ? new Blob([blob, MARK + JSON.stringify(details) + '\n'], { type: 'text/csv' }) : blob;

let table = null;
export function crc32(bytes) {
  table ??= Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  let c = 0xffffffff; for (const b of bytes) c = table[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0;
}
/** A PNG with the details in a text field of its own, before the end. */
export async function inPng(blob, details) {
  if (!details) return blob;
  const png = new Uint8Array(await blob.arrayBuffer()), body = enc.encode(`iTXthackrf-web\0\0\0\0\0${JSON.stringify(details)}`), chunk = new DataView(new ArrayBuffer(body.length + 8));
  chunk.setUint32(0, body.length - 4); new Uint8Array(chunk.buffer).set(body, 4); chunk.setUint32(body.length + 4, crc32(body));
  return new Blob([png.subarray(0, png.length - 12), chunk.buffer, png.subarray(png.length - 12)], { type: 'image/png' });
}

const text = async (file, from, to) => dec.decode(await file.slice(from, to).arrayBuffer());
/** Pieces of a RIFF or PNG file one after another, until one gives an answer. */
async function pieces(file, at, step) { while (at < file.size) { const r = await step(at); if (r.found !== undefined) return r.found; at = r.next; } return null; }
const u32 = async (file, at, little) => { const v = new DataView(await file.slice(at, at + 4).arrayBuffer()); return v.byteLength === 4 ? v.getUint32(0, little) : 0; };

/**
 * The details in a file: a picture, a CSV or JSON from this page, a recording (.sigmf or its .sigmf-meta),
 * a WAV, the file beside a log, or a saved setup. Throws an error that says what is wrong.
 */
export async function readDetails(file) {
  const head = new Uint8Array(await file.slice(0, 512).arrayBuffer()), said = dec.decode(head); let d = null;
  if (PNG.every((b, i) => head[i] === b)) d = await pieces(file, 8, async at => {
    const size = await u32(file, at, false), kind = await text(file, at + 4, at + 8); if (kind !== 'iTXt') return { next: at + 12 + size };
    const s = await text(file, at + 8, at + 8 + size); return s.startsWith('hackrf-web\0') ? { found: JSON.parse(s.slice(15)) } : { next: at + 12 + size };
  });
  else if (said.startsWith('RIFF') && said.slice(8, 12) === 'WAVE') d = await pieces(file, 12, async at => {
    const size = await u32(file, at + 4, true), next = at + 8 + size + size % 2; if (await text(file, at, at + 4) !== 'LIST') return { next };
    const s = await text(file, at + 8, at + 8 + size), i = s.indexOf('ICMT'); return i < 0 ? { next } : { found: JSON.parse(s.slice(i + 8).replace(/\0+$/, '')) };
  });
  else if (dec.decode(head.subarray(257, 262)) === 'ustar') { const size = parseInt(dec.decode(head.subarray(124, 136)), 8); d = JSON.parse(await text(file, 512, 512 + size)).global?.[KEY] ?? null; }
  else if (/^\s*[{[]/.test(said)) {
    if (file.size > 300e6) throw new Error('That file is too large to look into.');
    let j; try { j = JSON.parse(await file.text()); } catch { throw new Error('That file is damaged: it is not JSON.'); }
    d = j.format === FORMAT ? j : j.format === 'hackrf-web-config' ? { format: FORMAT, version: 1, written: j.saved, app: j.app, setup: j } : j.global?.[KEY] ?? j.details ?? null;
  } else { const tail = await text(file, Math.max(0, file.size - 65536), file.size), i = tail.lastIndexOf(MARK); if (i >= 0) d = JSON.parse(tail.slice(i + MARK.length).split('\n')[0]); }
  if (!object(d) || d.format !== FORMAT) throw new Error('That file does not say how it was made. Files from before version 0.3, and those made with the details switched off, don\'t.');
  if (!(d.version <= 1)) throw new Error('That file comes from a newer version of this page.');
  return { ...d, experiment: object(d.experiment) ? d.experiment : {}, setup: object(d.setup) ? d.setup : null, used: object(d.used) ? d.used : {} };
}

export const EXPERIMENT = { name: 'Name', notes: 'Notes', antenna: 'Antenna', cable: 'Cable and adapters', attenuator: 'Attenuator (dB)', other: 'Filter, amplifier, other' };
/** What was typed about the experiment, without the empty ones and nothing endless. */
export const cleanExperiment = e => Object.fromEntries(Object.keys(EXPERIMENT).map(k => [k, typeof e?.[k] === 'string' ? e[k].slice(0, k === 'notes' ? 4000 : 200) : '']).filter(([, v]) => v.trim()));
/** What is not the same: [[name, there, here], …]. there and here: { name: value }. */
export const differences = (there, here) => [...new Set([...Object.keys(there), ...Object.keys(here)])].filter(k => String(there[k] ?? '') !== String(here[k] ?? '')).map(k => [k, String(there[k] ?? ''), String(here[k] ?? '')]);
