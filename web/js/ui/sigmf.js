// sigmf.js — one IQ recording as a SigMF archive: a tar file named <name>.sigmf
// with <name>/<name>.sigmf-meta and <name>/<name>.sigmf-data in it.
// SPDX-License-Identifier: GPL-2.0-only

const enc = new TextEncoder();

function tarHeader(name, size) {
  const h = new Uint8Array(512);
  const put = (text, at) => h.set(enc.encode(text), at);
  const octal = (n, digits) => n.toString(8).padStart(digits, '0') + '\0';
  put(name, 0); put(octal(0o644, 7), 100); put(octal(0, 7), 108); put(octal(0, 7), 116);
  put(octal(size, 11), 124); put(octal(Math.floor(Date.now() / 1000), 11), 136);
  put('        ', 148); put('0', 156); put('ustar\0' + '00', 257);
  put(octal(h.reduce((a, b) => a + b, 0), 6) + ' ', 148);          // the sum counts its own field as spaces
  return h;
}

/** meta: the sidecar as an object. data: Blobs or byte arrays, bytes long together. */
export function sigmfArchive(name, meta, data, bytes) {
  const pad = n => new Uint8Array((512 - n % 512) % 512), text = enc.encode(JSON.stringify(meta, null, 2) + '\n');
  return new Blob([
    tarHeader(`${name}/${name}.sigmf-meta`, text.length), text, pad(text.length),
    tarHeader(`${name}/${name}.sigmf-data`, bytes), ...data, pad(bytes),
    new Uint8Array(1024)], { type: 'application/x-tar' });
}
