// picture.js — puts the strips a weather satellite sends together to pictures.
// SPDX-License-Identifier: GPL-2.0-only

const WIDTH = 1568, HIGH = 8, STRIP = 1231.2;     // pixels, lines of a strip, and ms between strips
const DAY = 86400000, NEW_PASS = 15 * 60000, KEEP = 12, MOST = 1200;     // strips: 25 minutes

/** Milliseconds from a to b, across midnight if need be. */
const after = (a, b) => { const d = (b - a) % DAY; return d > DAY / 2 ? d - DAY : d < -DAY / 2 ? d + DAY : d; };
const clock = ms => new Date(ms).toISOString().slice(11, 16);

/** The passes so far, newest last. A pass: { first (ms), last, rows, channels: Map(channel → Map(row → pixels)) }. */
export function createPasses() {
  const passes = [];
  return {
    passes,
    /** strip: { channel, time, pixels: Uint8Array }. → { pass, row, moved }; moved: earlier rows changed place. */
    add({ channel, time, pixels }) {
      let pass = passes.at(-1), moved = false;
      if (!pass || Math.abs(after(pass.last, time)) > NEW_PASS || after(pass.first, time) / STRIP > MOST) { pass = { first: time, last: time, rows: 0, channels: new Map() }; passes.push(pass); if (passes.length > KEEP) passes.shift(); }
      let row = Math.round(after(pass.first, time) / STRIP);
      if (row < 0) {                                              // channels don't come in step
        for (const [c, rows] of pass.channels) pass.channels.set(c, new Map([...rows].map(([r, x]) => [r - row, x])));
        pass.rows -= row; pass.first = time; row = 0; moved = true;
      }
      if (!pass.channels.has(channel)) pass.channels.set(channel, new Map());
      pass.channels.get(channel).set(row, pixels);
      if (after(pass.last, time) > 0) pass.last = time;
      pass.rows = Math.max(pass.rows, row + 1);
      return { pass, row, moved };
    },
  };
}
/** What can be shown of a pass: [[value, text], …]. Colour needs the first two channels. */
export function viewsOf(pass) {
  const c = [...pass.channels.keys()].sort();
  return [...(c.includes(1) && c.includes(2) ? [['colour', 'Colour (channels 2, 2, 1)']] : []), ...c.map(n => [String(n), `Channel ${n}${n > 3 ? ', infrared' : ''}`])];
}
/** One strip as RGBA. Infrared is turned round, so that cold clouds are white. Missing: black. */
export function paint(pass, view, row) {
  const out = new Uint8ClampedArray(WIDTH * HIGH * 4), from = n => pass.channels.get(n)?.get(row);
  const [r, g, b] = view === 'colour' ? [from(2), from(2), from(1)] : Array(3).fill(from(+view)), flip = +view > 3 ? 255 : 0;
  for (let i = 0; i < WIDTH * HIGH; i++) { out[4 * i] = r ? r[i] ^ flip : 0; out[4 * i + 1] = g ? g[i] ^ flip : 0; out[4 * i + 2] = b ? b[i] ^ flip : 0; out[4 * i + 3] = 255; }
  return out;
}

export function createPicture({ canvas, passSel, viewSel, turn, note, save }) {
  const store = createPasses(), ctx = canvas.getContext('2d'); let pass = null, view = '', chosen = false;
  const strip = row => ctx.putImageData(new ImageData(paint(pass, view, row), WIDTH, HIGH), 0, row * HIGH);
  function draw() { canvas.width = WIDTH; canvas.height = Math.max(1, (pass?.rows || 0) * HIGH); canvas.hidden = !pass; save.disabled = !pass; for (let r = 0; pass && r < pass.rows; r++) strip(r); }
  function tell() { note.textContent = pass ? `${pass.rows * HIGH} lines, taken ${clock(pass.first)} to ${clock(pass.last)} by the satellite's clock.` : 'Nothing yet. The first lines come a few seconds after the signal is strong enough.'; }
  function lists() {
    passSel.replaceChildren(...store.passes.map((p, i) => new Option(clock(p.first), i, false, p === pass)));
    const views = pass ? viewsOf(pass) : []; if (!views.some(([v]) => v === view)) view = views[0]?.[0] || '';
    viewSel.replaceChildren(...views.map(([v, t]) => new Option(t, v, false, v === view)));
  }
  passSel.addEventListener('change', () => { pass = store.passes[passSel.value]; lists(); draw(); tell(); });
  viewSel.addEventListener('change', () => { view = viewSel.value; chosen = true; draw(); });
  turn.addEventListener('click', () => { const on = turn.getAttribute('aria-pressed') !== 'true'; turn.setAttribute('aria-pressed', String(on)); canvas.classList.toggle('turned', on); });
  tell(); draw();
  return {
    /** The strips of a bundle of packets. */
    add(packets) {
      for (const { picture: p } of packets) {
        if (!p || p.width !== WIDTH) continue;
        const latest = !pass || pass === store.passes.at(-1), had = pass, pixels = Uint8Array.from(atob(p.pixels), c => c.charCodeAt(0));
        const got = store.add({ channel: p.channel, time: p.time, pixels });
        if (latest) pass = got.pass;
        if (!store.passes.includes(pass)) pass = store.passes[0];
        const seen = view; if (!chosen && viewsOf(pass)[0][0] === 'colour') view = 'colour';
        lists(); if (got.pass !== pass) continue;
        if (got.moved || had !== pass || seen !== view || canvas.height < pass.rows * HIGH) draw(); else strip(got.row);
      }
      tell();
    },
    get lines() { return pass ? pass.rows * HIGH : 0; },
    /** As a PNG, the way it is turned. */
    async png() {
      const out = document.createElement('canvas'); out.width = canvas.width; out.height = canvas.height; const c = out.getContext('2d');
      if (canvas.classList.contains('turned')) { c.translate(out.width, out.height); c.rotate(Math.PI); }
      c.drawImage(canvas, 0, 0); return new Promise(done => out.toBlob(done, 'image/png'));
    },
  };
}
