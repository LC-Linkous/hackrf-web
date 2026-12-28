// export.js — CSV, PNG, device screenshot.
// SPDX-License-Identifier: GPL-2.0-only

export function download(name, blob) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
export const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

/** Two columns, like tsapython's save_scan_csv.py; the unit is in the header. */
export function csvBlob(sw) {
  const rows = [`Frequency_Hz,Level_${(sw.unit || 'dB').replace(/[^A-Za-z]/g, '')}`];
  for (let i = 0; i < sw.pts; i++) rows.push(`${Math.round(sw.f[i])},${sw.dbm[i].toFixed(3)}`);
  return new Blob([rows.join('\n') + '\n'], { type: 'text/csv' });
}

/** Every window as it is on screen, in one picture. A canvas is transparent: put the page's background behind it, or dark-theme labels vanish on white. */
export function canvasPng(canvases, name) {
  const at = canvases.map(c => c.getBoundingClientRect()), dpr = canvases[0].width / at[0].width;
  const x0 = Math.min(...at.map(r => r.left)), y0 = Math.min(...at.map(r => r.top));
  const c = document.createElement('canvas'); c.width = Math.round((Math.max(...at.map(r => r.right)) - x0) * dpr); c.height = Math.round((Math.max(...at.map(r => r.bottom)) - y0) * dpr);
  const ctx = c.getContext('2d'); ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--screen').trim() || '#111';
  ctx.fillRect(0, 0, c.width, c.height); canvases.forEach((v, i) => ctx.drawImage(v, Math.round((at[i].left - x0) * dpr), Math.round((at[i].top - y0) * dpr)));
  c.toBlob(b => download(name, b), 'image/png');
}

export function rgbaToPngDownload({ width, height, rgba }, name) {
  const c = document.createElement('canvas'); c.width = width; c.height = height;
  const ctx = c.getContext('2d'); const img = ctx.createImageData(width, height); img.data.set(rgba); ctx.putImageData(img, 0, 0);
  canvasPng(c, name);
}
