// The page's own arithmetic, without a browser: node --test tests/page.test.mjs
// SPDX-License-Identifier: GPL-2.0-only
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const js = p => import(new URL(`../web/js/${p}`, import.meta.url));
const root = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const sa = await js('sa.js');
const { frameToSweep } = await js('device/hackrf.js');
const { isLoopback, parseBinaryFrame } = await js('device/bridge-link.js');
const { createRecorder, MAX_POINTS } = await js('ui/recorder.js');
const { buildLut, buildPixels } = await js('plot/palettes.js');

const frame = (extra = {}) => ({ kind: 'spectrum', start: 0, stop: 4000, points: 4, unit: 'dBFS', t: 1, seq: 1, mode: 'iq', level: Float32Array.of(-90, -20, -90, -90), settings: {}, ...extra });

test('bins sit half a bin inside the edges, so an FFT centre bin reads its true frequency', () => {
  const rate = 8e6, n = 2048, center = 100e6, bw = rate / n;
  const sw = frameToSweep(frame({ start: center - rate / 2 - bw / 2, stop: center + rate / 2 - bw / 2, points: n, level: new Float32Array(n) }));
  assert.ok(Math.abs(sw.f[n / 2] - center) < 1e-3);
  assert.ok(Math.abs(sw.binWidth - bw) < 1e-6);
});

test('each mode is labelled with the unit the bridge sent', () => {
  assert.equal(frameToSweep(frame()).unit, 'dBFS');
  assert.equal(frameToSweep(frame({ unit: 'dB(hackrf_sweep)', level_unit: 'dBFS' })).unit, 'dB');
  assert.equal(frameToSweep(frame({ unit: undefined, level_unit: 'dBFS' })).unit, 'dBFS');   // a 0.2 bridge
});

test('band power of a Hann-windowed tone is the tone, not 1.8 dB more', () => {
  const tone = Float32Array.of(-200, -6.02, 0, -6.02, -200);         // a Hann window's main lobe
  assert.ok(Math.abs(sa.bandPower(tone, 0, 4, 1.5)) < 0.01);
  assert.equal(frameToSweep(frame({ rbw: 1500 })).enbw, 1.5);
  assert.equal(frameToSweep(frame({ mode: 'sweep' })).enbw, 1);
});

test('squeezing never hides a narrow signal', () => {
  for (const [bins, cols] of [[8192, 451], [50200, 2048], [3000, 2048], [7, 3]]) for (const at of [0, 1, bins >> 1, bins - 1]) {
    const level = new Float32Array(bins).fill(-100); level[at] = -10;
    const out = sa.peakColumns(level, cols);
    assert.equal(out.length, cols); assert.equal(Math.max(...out), -10);
    assert.ok(Math.abs(out.indexOf(-10) - at * cols / bins) <= 1);
  }
  assert.deepEqual([...sa.peakColumns([1, 2], 5)], [1, 2]);
});

test('frequencies get as many decimals as the bins need', () => {
  assert.equal(sa.fmtHzTo(2437e6, 3906), '2.437000 GHz');
  assert.notEqual(sa.fmtHzTo(5800e6, 100e3), sa.fmtHzTo(5800.1e6, 100e3));
  assert.equal(sa.fmtHzTo(98.1e6, 1e5), '98.1 MHz'); assert.equal(sa.fmtHzTo(100e6, 20e6), '100 MHz');
  assert.equal(sa.fmtHzTo(0, 100), '0 Hz'); assert.equal(sa.fmtHzTo(NaN, 1), '—');
  assert.equal(sa.fmtHzExact(98.1e6), '98.1 MHz'); assert.equal(sa.fmtHzExact(6e9), '6 GHz');
  assert.equal(sa.fmtHzExact(433.92e6), '433.92 MHz'); assert.equal(sa.fmtHzExact(100e6), '100 MHz');
});

test('only a bridge on this computer is accepted', () => {
  for (const a of ['127.0.0.1:8765', 'localhost:1', '127.0.0.1']) assert.ok(isLoopback(a), a);
  for (const a of ['evil.example:80', '127.0.0.1.evil.example', '127.0.0.1:80@evil.example', 'localhost:1/x', '', ' 127.0.0.1', '0.0.0.0:1', '127.0.0.1\n']) assert.ok(!isLoopback(a), a);
});

test('binary frames survive a header of any length', () => {
  for (const pad of ['', 'a', 'ab', 'abc']) {
    const h = new TextEncoder().encode(JSON.stringify({ kind: 'spectrum', pad })), v = Float32Array.of(-1.5, -2.5);
    const buf = new Uint8Array(4 + h.length + 8); new DataView(buf.buffer).setUint32(0, h.length, true); buf.set(h, 4); buf.set(new Uint8Array(v.buffer), 4 + h.length);
    assert.deepEqual([...parseBinaryFrame(buf.buffer).level], [-1.5, -2.5]);
  }
});

test('page recording stops at its limit, and exports what it has', async () => {
  const rec = createRecorder(); let full = 0; rec.onFull = () => full++;
  const sw = frameToSweep(frame({ unit: 'dB(hackrf_sweep)', mode: 'sweep' }));
  rec.start(); rec.addSweep(sw); rec.addSweep(sw);
  const csv = (await rec.sweepsCsv().text()).split('\n');
  assert.equal(csv.length, 10); assert.equal(csv[2].split(',').slice(4).join(), '1500,-20.00,dB');
  assert.equal(JSON.parse(await rec.jsonBlob({ version: 'x' }).text()).sweeps[1].dbm.length, 4);
  assert.equal((await rec.waterfallCsv().text()).trim().split('\n').length, 4);
  rec.addSweep({ ...sw, pts: MAX_POINTS });
  assert.ok(full === 1 && !rec.on && rec.full);
  rec.clear(); assert.ok(!rec.full);
});

test('waterfall pixels are the palette, opaque', () => {
  const px = new Uint8Array(buildPixels('viridis').buffer);
  assert.equal(`rgb(${px[400]},${px[401]},${px[402]})`, buildLut('viridis')[100]); assert.equal(px[403], 255);
});

const scripts = readdirSync(new URL('../web/js', import.meta.url), { recursive: true }).map(f => f.replaceAll('\\', '/')).filter(f => f.endsWith('.js')).map(f => [f, root(`web/js/${f}`)]);
test('nothing from outside goes in as HTML', () => {
  // lists that this page has in its own code, and nothing else
  for (const [f, code] of scripts) for (const m of code.matchAll(/(\S+)\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write/g)) assert.match(m[1] || '', /'(presetSel|sampleRate|fftSize|palette)'/, `${f}: ${m[0]}`);
});

test('page and bridge carry the same version', () => {
  const page = /APP_VERSION = '([^']+)'/.exec(root('web/js/app/state.js'))[1], bridge = /^version = "([^"]+)"/m.exec(root('bridge/pyproject.toml'))[1];
  assert.equal(page, bridge);
  // Every other place that names it, or a release goes out with an old number
  const v = page.replaceAll('.', '\\.'); assert.match(root('bridge/uv.lock'), new RegExp(`name = "hackrf-web"\r?\nversion = "${v}"`));
  assert.match(root('README.md'), new RegExp(`hackrf-web bridge ${v} `)); assert.match(root('PROTOCOL.md'), new RegExp(`hackrf-web ${v}\\. `)); assert.match(root('PROTOCOL.md'), new RegExp(`"version": "${v}"`));
  if (!page.includes('dev')) assert.match(root('CHANGELOG.md'), new RegExp(`^## v${v} — \\d{4}-\\d\\d-\\d\\d\r?$`, 'm'));
});

test('a downloaded recording is a tar any SigMF reader can open', async () => {
  const { sigmfArchive } = await js('ui/sigmf.js');
  const name = 'hackrf-2026-12-28-12-00-00', data = new Uint8Array(1300).map((_, i) => i), meta = { global: { 'core:datatype': 'ci8' } };
  const tar = new Uint8Array(await sigmfArchive(name, meta, [new Blob([data.slice(0, 1000)]), data.slice(1000)], 1300).arrayBuffer());
  assert.equal(tar.length % 512, 0);
  const files = {}, text = b => new TextDecoder().decode(b).split('\0')[0];
  for (let at = 0; tar[at];) {
    const h = tar.slice(at, at + 512), size = parseInt(text(h.slice(124, 136)), 8), sum = parseInt(text(h.slice(148, 156)), 8);
    h.fill(32, 148, 156); assert.equal(h.reduce((a, b) => a + b, 0), sum);
    files[text(h.slice(0, 100))] = tar.slice(at + 512, at + 512 + size); at += 512 + Math.ceil(size / 512) * 512;
  }
  assert.deepEqual(Object.keys(files), [`${name}/${name}.sigmf-meta`, `${name}/${name}.sigmf-data`]);
  assert.deepEqual(files[`${name}/${name}.sigmf-data`], data);
  assert.deepEqual(JSON.parse(text(files[`${name}/${name}.sigmf-meta`])), meta);
});

test('documentation links work from the hosted page and from a local copy', async () => {
  const { docUrl } = await js('ui/about.js');
  assert.equal(docUrl('protocol', 'someone.github.io'), 'protocol/');
  assert.equal(docUrl('protocol', '127.0.0.1'), 'https://github.com/LC-Linkous/hackrf-web/blob/main/PROTOCOL.md');
  assert.equal(docUrl('using', '127.0.0.1'), 'https://github.com/LC-Linkous/hackrf-web/blob/main/docs/USING.md');
  assert.equal(docUrl('protocol', '192.168.1.50'), docUrl('protocol', '127.0.0.1'));
});

test('every control the script uses is on the page, once', () => {
  const ids = [...root('web/index.html').matchAll(/ id="([\w-]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const [f, code] of scripts) if (f.startsWith('app/')) for (const [, id] of code.matchAll(/\$\('([\w-]+)'\)/g)) assert.ok(ids.includes(id), `${f}: ${id}`);
});

test('top peaks are spread out, not all on one wide signal', () => {
  const level = new Float32Array(1000).fill(-100); for (let i = 480; i < 520; i++) level[i] = -20 - (i % 7); level[100] = -40; level[900] = -50;
  const at = sa.findPeaks(level, { count: 4, minSep: 20 });
  assert.ok(at.includes(100) && at.includes(900) && at.every((a, i) => at.every((b, j) => i === j || Math.abs(a - b) >= 20)));
});

test('bands: the file is sound, and what is wide is never pushed out by what is narrow', async () => {
  const { bandsAt, bandsIn, layoutBands } = await js('plot/bands.js');
  const { bands } = JSON.parse(root('web/bands.json'));
  for (const b of bands) {
    assert.ok(b.lo >= 1e6 && b.lo < b.hi && b.hi <= 6e9, b.name); assert.ok(['all', 'us', 'eu'].includes(b.region), b.name);
    assert.ok(b.name.length <= 28 && b.note.length <= 120 && b.kind, b.name);
  }
  assert.equal(bandsAt(bands, 'us', 98.1e6)[0].name, 'FM broadcast');
  assert.equal(bandsAt(bands, 'us', 144.39e6)[0].name, 'APRS');                    // the narrowest one there
  assert.ok(!bandsAt(bands, 'us', 446.1e6).some(b => b.name === 'PMR446') && bandsAt(bands, 'eu', 446.1e6).some(b => b.name === 'PMR446'));
  for (const region of ['us', 'eu']) for (const [lo, hi] of [[1e6, 6e9], [1e6, 1e9], [400e6, 470e6], [98e6, 98.2e6]]) {
    const sx = f => 58 + (f - lo) / (hi - lo) * 900, out = layoutBands(bandsIn(bands, region, lo, hi), sx, 58, 958, t => 6 * t.length);
    const box = out.map(o => [o.lane, o.x, o.x + o.w + (o.text === 'beside' ? 6 * o.band.name.length + 8 : 0)]);
    for (const [l, a, b] of box) { assert.ok(a >= 58 && b <= 959.5); assert.equal(box.filter(([m, c, d]) => m === l && c < b && a < d).length, 1, 'no overlap'); }
    if (hi === 1e9) assert.ok(out.some(o => /FM broadcast/.test(o.band.name)));
  }
});

test('signal health in words agrees with the verdict', async () => {
  const { describeHealth, describeAutoGain } = await js('ui/health.js');
  const h = (verdict, adc_counts, clip_fraction = 0) => describeHealth({ verdict, adc_counts, clip_fraction, reasons: ['why'] });
  assert.equal(h('clipping', 128, 0.2).title, 'Too much gain'); assert.match(h('clipping', 128, 0.2).text, /20%/);
  for (const v of ['under_driven', 'stuck_dc', 'ok']) assert.equal(h(v, 6).title, 'Too little gain');
  assert.equal(h('stuck_dc', 90).title, 'Mostly DC'); assert.equal(h('ok', 60).level, 'ok'); assert.equal(h('no_carrier', 60).text, 'why');
  assert.match(describeAutoGain({ status: 'nothing', lna: 0, vga: 62 }), /stay as they were/);
  assert.match(describeAutoGain({ status: 'clipping', lna: 0, vga: 0 }, true), /amplifier off/);
});

test('pieces of sound follow each other, and catch up after a gap or a backlog', async () => {
  const { startAt } = await js('ui/player.js');
  assert.equal(startAt(10, 10.2), 10.2);                      // in time: straight after the last one
  assert.equal(startAt(10, 0), 10.25);                        // the first one, or it ran dry
  assert.equal(startAt(10, 9.9), 10.25); assert.equal(startAt(10, 11.5), null);       // too much waiting: leave it out, never on top of the others
});

test('a scan range is cut into spans that hold every channel once', async () => {
  const { RANGES, scanWindows } = await js('ui/scanplan.js');
  for (const rate of [2e6, 8e6, 20e6]) for (const r of [...RANGES.us, ...RANGES.eu, { f_min: 100e6, f_max: 120e6, step: 25e3, name: 'x' }]) {
    const w = scanWindows(r.f_min, r.f_max, r.step, rate), all = w.flatMap(x => Array.from({ length: Math.round((x.f_max - x.f_min) / r.step) + 1 }, (_, i) => Math.round(x.f_min + i * r.step)));
    assert.equal(all.length, Math.floor((r.f_max - r.f_min) / r.step + 1e-6) + 1, r.name); assert.equal(new Set(all).size, all.length);
    assert.ok(Math.abs(all.at(-1) - r.f_max) < r.step);
    for (const x of w) assert.ok(Math.max(x.f_max - x.center, x.center - x.f_min) <= 0.4 * rate + r.step, `${r.name} at ${rate}`);
  }
});

test('packets are grouped by where they are', async () => {
  const { busiest, fmtLength } = await js('ui/packets.js');
  const at = f => ({ freq: f });
  assert.deepEqual(busiest([at(433.92e6), at(433.921e6), at(868.3e6)]).map(g => g.count), [2, 1]);
  assert.deepEqual([0.0021, 0.0204, 1.52].map(fmtLength), ['2.1 ms', '20 ms', '1.5 s']);
});

const blePacket = (extra = {}) => ({ t: 1798490000.25, type: 'ADV_IND', who: 'C0:DE:C0:FF:EE:01', name: '', info: 'maker Ruuvi, data 05', facts: { maker: 'Ruuvi' }, freq: 2426e6, level: -40, raw: 'd6be898e' + '4206' + '01eeffc0dec0' + '112233', ...extra });

test('BLE packets are saved the way Wireshark reads them', async () => {
  const { toPcap } = await js('ui/packets.js'), v = new DataView(toPcap([blePacket(), blePacket({ t: 1798489999, freq: 2480e6 })]));
  assert.deepEqual([v.getUint32(0, true), v.getUint16(4, true), v.getUint16(6, true), v.getUint32(20, true)], [0xa1b2c3d4, 2, 4, 256]);
  assert.deepEqual([v.getUint32(24, true), v.getUint32(28, true), v.getUint32(32, true)], [1798489999, 0, 25]);     // the older one first
  assert.equal(v.getUint8(40), 39); assert.equal(v.getUint32(50, true), 0x8e89bed6);
  const second = 24 + 16 + 25; assert.equal(v.getUint32(second + 4, true), 250000); assert.equal(v.getUint8(second + 16), 12); assert.equal(v.byteLength, 24 + 2 * 41);
});

test('packets add up to senders, and survive a comma', async () => {
  const { tally, toCsv, sameKey } = await js('ui/packets.js'), by = new Map();
  assert.match(toCsv([blePacket({ t: 1, name: '=HYPERLINK("x")', seen: 1 })]), /,"'=HYPERLINK\(""x""\)",/);
  const list = [blePacket({ t: 1, name: 'tag', facts: { battery: '90' } }), blePacket({ t: 2, who: 'AA', name: 'x' }), blePacket({ t: 3 })]; for (const p of list) tally(by, p.who, p, true);
  const [b, a] = [...by.values()]; assert.deepEqual([a.name, a.seen, a.t, a.facts.battery, b.who], ['tag', 2, 3, '90', 'AA']);
  assert.match(toCsv([blePacket({ t: 1, name: 'tag', seen: 7 })]), /1970-01-01T00:00:01.000Z,7,ADV_IND,C0:DE:C0:FF:EE:01,tag,"maker Ruuvi, data 05",2426000000,-40.0,d6be/);
  assert.equal(sameKey({ who: 'a', raw: '01', type: 'x', name: '', info: 'i' }, 'wifi'), sameKey({ who: 'a', raw: '02', type: 'x', name: '', info: 'i' }, 'wifi'));
  assert.notEqual(sameKey({ who: 'a', raw: '01' }, 'ble'), sameKey({ who: 'a', raw: '02' }, 'ble'));
});

test('every monitor can be tuned to, with the DC spike out of the way', async () => {
  const { MONITORS, channelsOf, mustMove, usualFreq } = await js('ui/monitors.js'), html = root('web/index.html');
  for (const [kind, m] of Object.entries(MONITORS)) {
    assert.ok(html.includes(`<option value="${kind}">`), kind); assert.ok(m.hint.length < 240, kind);
    if (!m.rate) continue;
    for (const region of ['us', 'eu']) { const f = usualFreq(kind, region); assert.ok(f > 1e6 && f < 6e9, kind); for (const [name, hz] of channelsOf(kind, region)) assert.ok(name && hz > 1e8 && hz < 6e9, name); assert.equal(mustMove(kind, f, f + m.aside, m.rate), false, kind); assert.equal(mustMove(kind, f, f + m.rate / 2, m.rate), true, kind); if (m.aside) assert.equal(mustMove(kind, f, f, m.rate), true, kind); }
  }
});

test('the strips of a satellite pass find their places', async () => {
  const { createPasses, viewsOf, paint } = await js('ui/picture.js'), store = createPasses(), t0 = 86400000 - 1000, px = v => new Uint8Array(1568 * 8).fill(v);
  store.add({ channel: 1, time: t0, pixels: px(10) });
  assert.equal(store.add({ channel: 1, time: (t0 + 2 * 1231) % 86400000, pixels: px(12) }).row, 2);       // across midnight, one missing
  const early = store.add({ channel: 2, time: t0 - 1230, pixels: px(20) });
  assert.deepEqual([early.row, early.moved, early.pass.rows], [0, true, 4]);
  const pass = store.passes[0];
  assert.deepEqual(viewsOf(pass).map(([v]) => v), ['colour', '1', '2']);
  assert.deepEqual([...paint(pass, '1', 1).slice(0, 4)], [10, 10, 10, 255]); assert.deepEqual([...paint(pass, '1', 2).slice(0, 4)], [0, 0, 0, 255]);
  assert.deepEqual([...paint(pass, 'colour', 0).slice(0, 4)], [20, 20, 0, 255]);
  store.add({ channel: 5, time: 6000000, pixels: px(0) }); assert.equal(store.passes.length, 2); assert.equal(paint(store.passes[1], '5', 0)[0], 255);
});

test('Wi-Fi packets are saved without the BLE header', async () => {
  const { toPcap } = await js('ui/packets.js'), v = new DataView(toPcap([{ t: 1798490000, freq: 2412e6, raw: '80000000' }], 'wifi'));
  assert.deepEqual([v.getUint32(20, true), v.getUint32(32, true), v.getUint8(40), v.byteLength], [105, 4, 0x80, 44]);
});

test('packet filters read like Wireshark\'s', async () => {
  const { compileFilter, also, only } = await js('ui/packetfilter.js');
  const p = { who: '1A:3C:06:54:7A:C8', name: 'Xiaomi 13', type: 'beacon', info: 'channel 6, security WPA2', facts: { channel: 6, security: 'WPA2', temperature: '24.4 °C', 'hops left': 3 }, freq: 2412000003, level: -38, seen: 4, raw: '80ff' };
  const yes = ['', 'xiaomi', '1a:3c:06', '"Xiaomi 13"', 'channel == 6', 'channel==6&&level>-40', 'name contains "mi 1" or channel == 11', 'temperature >= 24.4', 'hops_left == 3', 'freq == 2412', 'freq > 2.4 GHz', 'seen > 3', 'says matches "wpa[23]"', 'temperature', '(channel == 1 || channel == 6) && type == beacon'];
  const no = ['nope', 'Rock and Roll', 'channel == 6 and level > -30', '!(who == 1A:3C:06:54:7A:C8)', 'not beacon', 'temperature<20', 'freq > 2.5GHz', 'security != WPA2', 'altitude > 3'];
  for (const f of yes) assert.deepEqual([f, compileFilter(f).test(p), compileFilter(f).error], [f, true, '']);
  for (const f of no) assert.deepEqual([f, compileFilter(f).test(p), compileFilter(f).error], [f, false, '']);
  for (const f of ['level >', 'level > loud', '(channel == 6', 'channel == 6 level > 3', 'name ~ "("']) { assert.ok(compileFilter(f).error, f); assert.ok(compileFilter(f).test(p), f); }
  assert.ok(compileFilter(also('a == 1 || name contains Xi', only('hops left', 3))).test(p));
  assert.ok(compileFilter(only('width', 50)).test({ width: 50000, freq: 1e8 })); assert.ok(compileFilter('length < 2').test({ seconds: 0.001 }));
});

test('the waterfall keeps the time it is asked for, and every burst in it', async () => {
  const { addRow, shareLines, WATERFALL_ROWS } = await js('plot/waterfall.js'), rows = [];
  for (let i = 0; i < 12 * 120; i++) addRow(rows, Float32Array.of(-90, i === 1000 ? -10 : -90), i * 1000 / 12, 60);
  assert.ok(rows.length <= WATERFALL_ROWS && rows.length > 500); const span = (rows[0].end - rows.at(-1).t) / 1000; assert.ok(span > 58 && span <= 61, span);
  assert.equal(Math.max(...rows.map(r => r[1])), -10); const few = shareLines(rows, 50); assert.ok(few.length > 40 && few.length <= 52, `${few.length}`); assert.ok(few.every((l, i) => l.from === (i ? few[i - 1].to : 0)) && few.at(-1).to === rows.length);       // every line once
  const ends = few.slice(1, 40).map(l => rows[l.to - 1]); addRow(rows, Float32Array.of(-90, -90), 120500, 60); const now = new Set(shareLines(rows, 50).map(l => rows[l.to - 1])); assert.ok(ends.every(r => now.has(r)), 'they stay together');
  addRow(rows, Float32Array.of(-90, -90), 121000, 600); assert.ok(rows.every((r, i) => !i || r.slot <= rows[i - 1].slot), 'another scale');
});

test('the constellation is enlarged only as far as the signal fits', async () => {
  const { zoomFor } = await js('plot/iq.js'), snap = v => ({ count: 1000, iq: Int8Array.from({ length: 2000 }, (_, i) => i % 2 ? v : -v) });
  assert.deepEqual([3, 7, 14, 40, 127].map(v => zoomFor(snap(v))), [16, 16, 8, 2, 1]);
});

test('setups are saved without what must not travel, and odd ones are refused', async () => {
  const { make, parse, putField, FIELDS } = await js('ui/configs.js'), html = root('web/index.html');
  for (const id of FIELDS) assert.ok(html.includes(`id="${id}"`), id);
  for (const id of ['amp', 'antPower', 'txEnable', 'txAmp', 'txFreq', 'pagerText', 'bridgeToken', 'bridgeAddr']) assert.ok(!FIELDS.includes(id), id);
  const c = make({ palette: 'x', bridgeAddr: '127.0.0.1:1' }, { fMin: '88' }, {}, '1'); assert.ok(!JSON.stringify(c).includes('127.0.0.1')); assert.equal(parse(JSON.stringify(c)).fields.fMin, '88');
  for (const bad of ['nope', '{}', '[]', 'null', '{"format":"hackrf-web-config","version":9}']) assert.throws(() => parse(bad), Error, bad);
  assert.deepEqual(parse('{"format":"hackrf-web-config","version":1,"fields":[1],"settings":"x"}').fields, {});
  const el = { type: 'number', min: '1', max: '10', value: '5' }; assert.deepEqual([putField(el, '7'), putField(el, 99), putField(el, 'x'), putField(el, { a: 1 }), el.value], [true, false, false, false, '7']);
  assert.equal(putField({ type: 'select-one', options: [{ value: 'a' }], value: 'a' }, 'b'), false);
});

test('presets fit what the board can do', async () => {
  const { PRESETS, LIMITS } = await js('device/models.js'); assert.ok(PRESETS.length >= 16); assert.equal(new Set(PRESETS.map(p => p.key)).size, PRESETS.length);
  const widths = [...root('web/index.html').match(/<select id="binWidth">.*?<\/select>/s)[0].matchAll(/value="(\d+)"/g)].map(m => +m[1]);
  for (const p of PRESETS) { assert.ok(p.f_min >= LIMITS.freqMin && p.f_max <= LIMITS.freqMax && p.f_min < p.f_max, p.key); assert.ok(LIMITS.sampleRates.includes(p.sample_rate), p.key); assert.ok(p.center >= p.f_min && p.center <= p.f_max, p.key); assert.ok(widths.includes(p.bin_width || 100e3), p.key); assert.ok((p.f_max - p.f_min) / (p.bin_width || 100e3) <= 10000, p.key); }
  for (const r of LIMITS.sampleRates) assert.equal(r % 250e3, 0);
});

test('tick boxes and typed filters are the same thing', async () => {
  const { compileFilter, clauses, withValues, withLimit, also, only } = await js('ui/packetfilter.js');
  let f = withValues('', 'type', ['beacon']); f = withValues(f, 'channel', ['1', '6']); f = withValues(f, 'who', ['my phone'], true); f = withLimit(f, 'level', '>=', -60);
  assert.equal(f, 'type == beacon && channel in {1, 6} && !(who == "my phone") && level >= -60'); assert.equal(compileFilter(f).error, '');
  assert.deepEqual(clauses(f).map(c => [c.field, c.values || c.number, !!c.not]), [['type', ['beacon'], false], ['channel', ['1', '6'], false], ['who', ['my phone'], true], ['level', -60, false]]);
  assert.equal(withLimit(withValues(withValues(f, 'channel', []), 'who', [], true), 'level', '>=', null), 'type == beacon');
  assert.deepEqual(clauses('(a == 1 || a == 2) && name contains x').map(c => c.values), [['1', '2'], undefined]);         // typed by hand
  assert.deepEqual(clauses('a == 1 || b == 2').map(c => c.src), ['(a == 1 || b == 2)']);
  const p = { kind: 'wifi', protocol: 'Wi-Fi', who: 'A', name: 'x y', info: '', facts: { kind: 'Wi-Fi 4', channel: 6 } }, yes = ['protocol == wifi', 'protocol in {BLE, Wi-Fi}', 'kind == "Wi-Fi 4"', 'channel in {1,6}', also('x y', only('channel', 6)), '!(who in {B, C})'];
  for (const q of yes) assert.deepEqual([q, compileFilter(q).test(p), compileFilter(q).error], [q, true, '']);
  for (const q of ['protocol == ble', 'channel in {}', '!(who == A)']) assert.equal(compileFilter(q).test(p), false, q);
  for (const q of ['channel in {6', 'channel in {6, && x']) assert.ok(compileFilter(q).error, q);
});

const pkt = (i, x = {}) => ({ t: 1000 + i, type: i % 9 ? 'beacon' : 'data', who: `A${i % 40}`, name: `n${i % 3}`, info: `i${i % 50}`, raw: `0${i % 10}`, level: -30 - i % 60, freq: 2.412e9, facts: { channel: i % 13, temperature: `${(i / 7).toFixed(2)} °C`, security: i % 4 ? 'WPA2' : 'open' }, ...x });
test('one store for both packet lists: what the bridge counted, repeats, senders, and forgetting one kind', async () => {
  const { createDb } = await js('ui/packetdb.js'), db = createDb((k, w) => w === 'A1' ? 'mine' : undefined, true); let cleared = 0; db.onClear = () => cleared++;
  db.add('zigbee', [pkt(0), pkt(1), pkt(50)], { total: 3, lost: 0, bad: 2 }); db.add('ble', [pkt(0)], { total: 1, lost: 0 }); db.add('zigbee', [pkt(1, { t: 2000 })], { total: 9, lost: 0 });
  assert.equal(db.all.length, 5); const z = db.of('zigbee'); assert.equal(z.total, 9);        // the bridge sends the newest only, and counts all
  assert.deepEqual([z.senders.get('A1').seen, z.senders.get('A1').label, z.unique.size], [2, 'mine', 3]); assert.equal(db.all.at(-1).seen, 2);
  db.label('zigbee', 'A0', 'other'); assert.equal(db.all[0].label, 'other'); assert.equal(z.senders.get('A0').label, 'other');
  db.clear('zigbee'); assert.deepEqual([db.all.length, db.total, db.of('zigbee').total, db.of('ble').total, cleared], [1, 1, 0, 1, 1]); assert.equal(db.facts.get('channel').count, 1);
  db.add('zigbee', [pkt(2)], { total: 10, lost: 0 }); assert.equal(db.of('zigbee').total, 1);
  db.add('zigbee', [pkt(3)], { total: 1, lost: 0 }); assert.equal(db.of('zigbee').total, 2);                                                                // the monitor started again
});

test('what a file was made with can be read back from it', async () => {
  const { inCsv, inPng, readDetails, crc32, differences, cleanExperiment } = await js('ui/details.js'), { sigmfArchive } = await js('ui/sigmf.js');
  const d = { format: 'hackrf-web-details', version: 1, experiment: { name: 'Zoë', notes: 'a "b"\nc, d' }, setup: { fields: { lna: '24' } } }, same = async f => assert.deepEqual((await readDetails(f)).experiment, d.experiment);
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  await same(inCsv(new Blob(['a,b\n1,2\n'.repeat(20000)]), d)); await same(new Blob([JSON.stringify(d)])); await same(new Blob([JSON.stringify({ global: { 'hackrf-web:details': d } })]));
  await same(sigmfArchive('x', { global: { 'hackrf-web:details': d } }, [new Uint8Array(10)], 10));
  const end = new Uint8Array([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]), png = await inPng(new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 2, 73, 68, 65, 84, 1, 2, 0, 0, 0, 0]), end]), d);
  await same(png); const all = new Uint8Array(await png.arrayBuffer()); assert.deepEqual(all.slice(-12), end);
  const size = new DataView(all.buffer).getUint32(22), body = all.slice(26, 30 + size); assert.equal(new DataView(all.buffer).getUint32(30 + size), crc32(body));
  await assert.rejects(readDetails(new Blob(['a,b\n'])), /does not say/); await assert.rejects(readDetails(new Blob(['{"x"'])), /damaged/);
  assert.deepEqual(differences({ a: 1, b: 2 }, { a: '1', c: 3 }), [['b', '2', ''], ['c', '', '3']]); assert.deepEqual(cleanExperiment({ name: ' ', notes: 5, antenna: 'whip', x: 'y' }), { antenna: 'whip' });
});

test('what is typed on the Transmit tab becomes what the bridge asks for', async () => {
  const { SIGNALS, fieldsOf, plan, numbers, span, onReceiver, rangesText, forbidden, tooMuch, mostOut } = await js('ui/txform.js'), usual = k => Object.fromEntries(SIGNALS[k].fields.map(f => [f[0], String(f[3])])), common = { freq: 433.92e6, once: false, pause: 0, amplitude: 64, sample_rate: 0, offset: 0 };
  assert.deepEqual(plan('fm', usual('fm'), common), { freq: 433.92e6, params: { signal: { kind: 'fm', tone: 1000, deviation: 2500, sample_rate: 2e6 }, amplitude: 64, once: false } }); assert.deepEqual(plan('tone', {}, common), { freq: 433.92e6, params: null });
  // a sweep: from here to there, and the lowest sample rate that holds it
  const sweep = (start, stop, more) => plan('chirp', { start, stop, period: '10' }, { ...common, ...more }), s = sweep('430', '440'); assert.equal(s.freq, 435e6); assert.deepEqual(s.params.signal, { kind: 'chirp', period: 0.01, width: 10e6, sample_rate: 20e6 });
  assert.equal(sweep('430', '431').params.signal.sample_rate, 2e6); assert.equal(sweep('430', '431', { offset: 5e5 }).params.signal.offset, undefined); assert.deepEqual(span(s, null), [430e6, 440e6]);
  assert.throws(() => sweep('440', '430'), /below/); assert.throws(() => sweep('430', '447'), /16 MHz/); assert.throws(() => sweep('430', '440', { sample_rate: 8e6 }), /too wide/); assert.throws(() => sweep('0', '5'), /Start/);
  // every tile gives something the bridge knows, and only the fields that count
  for (const k of Object.keys(SIGNALS)) { const p = plan(k, usual(k), { ...common, file: 'a.iq', sound: 'a.wav' }); assert.ok(onReceiver(p).length > 20 && !/NaN|undefined/.test(onReceiver(p)), k); assert.ok(!numbers(p, null, { txvga: 0, amp: false, amplitude: 64 }).flat().join().includes('NaN'), k); }
  assert.equal(plan('digital', usual('digital'), common).params.signal.modulation, 'gfsk');
  for (const m of ['ook', 'fsk', 'gfsk', 'msk', 'bpsk', 'qpsk', 'qam16', 'noise', 'fm', 'am']) { const { signal } = plan('custom', { ...usual('custom'), modulation: m }, common).params; assert.equal(signal.kind, ['noise', 'fm', 'am'].includes(m) ? m : 'digital'); assert.equal('deviation' in signal, ['fsk', 'gfsk', 'fm'].includes(m), m); assert.equal('pattern' in signal, signal.kind === 'digital'); assert.equal('modulation' in signal, signal.kind === 'digital'); }
  assert.deepEqual(fieldsOf('custom', 'noise').map(f => f[0]), ['modulation', 'width', 'notch']); assert.throws(() => plan('custom', { ...usual('custom'), symbol_rate: '5000', modulation: 'fsk', deviation: '7000' }, common), /too wide/); assert.throws(() => plan('fm', usual('fm'), { ...common, offset: 9e5, sample_rate: 2e6 }), /offset/);
  assert.deepEqual(plan('file', { from: '1.5', seconds: '2' }, { ...common, file: 'a.iq', remove_dc: true, once: true, pause: 3 }).params, { file: 'a.iq', from: 1.5, seconds: 2, remove_dc: true, once: true });
  assert.throws(() => plan('fm', { tone: 'x', deviation: '5' }, common), /Tone/); assert.throws(() => plan('file', usual('file'), common), /recording/); assert.throws(() => plan('morse', { text: ' ', wpm: '15' }, common), /Text/); assert.throws(() => plan('tone', {}, { ...common, freq: NaN }), /Frequency/);
  assert.match(onReceiver(plan('am', usual('am'), common)), /12 dB lower/); assert.equal(mostOut(433e6) - 30, -15); assert.equal(rangesText([[433.05e6, 434.79e6], [902e6, 928e6]]), '433.05-434.79, 902-928');
  const l = { ranges: [[902e6, 928e6]], max_txvga: 20, amp: false, max_seconds: 30, bridge: { ranges: [], max_txvga: 47, amp: true, max_seconds: 10 }, protected: [[1559e6, 1610e6, 'GPS']] };
  assert.equal(forbidden(l, 914e6, 915e6), ''); assert.match(forbidden(l, 927.9e6, 928.1e6), /902-928/); assert.match(forbidden({ ...l, ranges: [] }, 1550e6, 1551e6, [1540e6, 1560e6]), /GPS/); assert.equal(forbidden(l, 914e6, 915e6, [900e6, 930e6]), ''); assert.match(forbidden({ ...l, ranges: [] }, 1575e6, 1576e6), /GPS/); assert.equal(forbidden(null, 1, 2), '');
  assert.equal(tooMuch(l, { txvga: 20, amp: false, seconds: 10 }), ''); assert.match(tooMuch(l, { txvga: 21, amp: false, seconds: 1 }), /20 dB/); assert.match(tooMuch(l, { txvga: 0, amp: true, seconds: 1 }), /amplifier/); assert.match(tooMuch(l, { txvga: 0, amp: false, seconds: 11 }), /10 s/);
});

test('levels in dBm follow the gain', async () => {
  const { calibrate, inDbm } = await js('ui/level.js'), sw = { mode: 'iq', unit: 'dBFS', pts: 5, f: [1, 2, 3, 4, 5], dbm: Float32Array.of(-70, -30, -70, -70, -70), settings: { lna: 32, vga: 28, amp: false } };
  const cal = calibrate(sw, 1, -40, 0), at = (x, c = cal) => inDbm({ ...sw, ...x }, c); assert.equal(at({}).dbm[1], -40); assert.equal(at({}).unit, 'dBm');
  assert.equal(at({ settings: { lna: 24, vga: 28, amp: true } }).dbm[1], -43); assert.equal(calibrate(at({}), 1, -40, 0).k, cal.k);           // also from a frame that is in dBm
  assert.equal(at({ mode: 'sweep' }).unit, 'dBFS'); assert.equal(at({ settings: { lna: null } }).unit, 'dBFS'); assert.equal(at({}, null).unit, 'dBFS');
  const lit = { ...sw.settings, antenna_power: true }, powered = calibrate({ ...sw, settings: lit }, 1, -40, 0); assert.equal(at({ settings: lit }).unit, 'dBFS'); assert.equal(at({}, powered).unit, 'dBFS'); assert.equal(at({ settings: lit }, powered).dbm[1], -40);      // power may have switched an amplifier on
});

test('the Packets tab counts what it says it counts', async () => {
  const { createDb, facetsOf, query, group, sortBy } = await js('ui/packetdb.js'), db = createDb(), list = Array.from({ length: 5000 }, (_, i) => pkt(i)); db.add('wifi', list);
  const f = 'channel in {1, 6} && security == WPA2 && level >= -70', fields = ['type', ...facetsOf(db, f)]; assert.deepEqual(fields, ['type', 'channel', 'security']);           // a temperature is different every time
  const q = query(db.all, f, { fields, bins: 50 }), fits = (p, any) => (any || [1, 6].includes(p.facts.channel)) && p.facts.security === 'WPA2' && p.level >= -70;
  assert.equal(q.rows.length, list.filter(p => fits(p)).length); assert.equal(q.counts.get('type').get('data'), list.filter(p => fits(p) && p.type === 'data').length);
  assert.equal(q.counts.get('channel').get('3'), list.filter(p => fits(p, true) && p.facts.channel === 3).length);         // not ticked: how many it would add
  assert.equal(q.bins.all.reduce((a, b) => a + b), 5000); assert.equal(q.bins.fits.reduce((a, b) => a + b), q.rows.length);
  assert.deepEqual(query(db.all, '', { range: [1010, 1019] }).rows.map(p => p.t), list.slice(10, 20).map(p => p.t));
  const by = group(db.all, 'senders'); assert.equal(by.length, 40); assert.deepEqual([by[3].seen, by[3].first, by[3].t, by[3].best], [125, 1003, 5963, Math.max(...list.filter(p => p.who === 'A3').map(p => p.level))]);
  assert.deepEqual(sortBy(db.all.slice(0, 30), 'temperature', true).map(p => p.t)[0], 1029); assert.equal(sortBy(db.all, 'level', false)[0].level, -89);
});
test('the store numbers, counts and forgets packets, and takes bursts, too', async () => {
  const { createDb, history, exportCsv, hexLines, valueOf } = await js('ui/packetdb.js'), db = createDb(); db.keep = 1000;
  for (let k = 0; k < 30; k++) db.add('ble', Array.from({ length: 100 }, (_, i) => pkt(k * 100 + i)));
  assert.ok(db.all.length >= 1000 && db.all.length <= 1051); assert.equal(db.total, 3000); assert.equal(db.dropped, 3000 - db.all.length); assert.equal(db.all.filter(p => p.new === 'yes').length, 0);       // heard before, though those packets are gone
  db.add('bursts', [0, 1].map(i => ({ t: 9000 + i, freq: 433.92e6 + 3e3 * i, width: 5e4, seconds: 0.02, level: -40, above: 20, steady: false }))); const b = db.all.at(-1);
  assert.deepEqual([b.who, b.protocol, b.new, b.seen, b.info], ['433.925 MHz', 'Burst', 'no', 2, '20 ms, 50 kHz wide']);
  const h = history(db.all, db.all.find(p => p.who === 'A7')); assert.equal(h.every, 40); assert.deepEqual([...h.series.keys()], ['level', 'channel', 'temperature']);
  assert.match(exportCsv([{ ...pkt(0), name: '=1+1', protocol: 'BLE', seen: 1 }]), /channel,temperature,security,raw_hex\n1970-01-01T00:16:40.000Z,BLE,1,data,A0,'=1\+1,i0,2412000000,-30.0,0,0.00 °C,open,00/);
  assert.deepEqual(hexLines('48690a', 2), [['0000', '48 69', 'Hi'], ['0002', '0a', '·']]); assert.equal(valueOf(pkt(7), 'channel'), 7);
});

const fileOf = (name, text, reads = []) => { const b = new TextEncoder().encode(text); return { name, bytes: b.length, read: async (o, n) => { reads.push(n); return b.slice(o, o + n).buffer; } }; };
test('a log is read back as it was, also only its end', async () => {
  const { readPackets, csvRows, kindOf } = await js('ui/packetfile.js'), { createDb, exportCsv, plain } = await js('ui/packetdb.js');
  assert.deepEqual(csvRows('a,"b ""c"", d\r\ne",\r\n,x\n"y"'), [['a', 'b "c", d\r\ne', ''], ['', 'x'], ['y']]); assert.deepEqual(['monitor-ble-2026-01-02-03-04-05.csv', 'hackrf-wifi-x.csv', 'notes.csv'].map(kindOf), ['ble', 'wifi', 'other']);
  const head = 'time_utc,seen,type,from,name,says,freq_hz,level_dbfs,raw_hex,facts\r\n', row = (i, name = 'n') => `${new Date(1.7e12 + i * 1000).toISOString().replace('Z', '+00:00')},${i + 1},ADV,AA:${i % 7},"${name}","says ""a, b""\n2020-01-01T not a row, ${i}",2402000000,-40.5,0a0b,"{""channel"": 37, ""temperature"": ""2${i % 10}.5 °C""}"\r\n`;
  const small = await readPackets(fileOf('monitor-ble-x.csv', head + row(0, "'=1+1") + row(1) + '2026-01-01T00:00:00+00:00,3,AD'), 100);
  assert.deepEqual([small.whole, small.odd, small.bare, small.packets.length], [true, 1, false, 2]);
  assert.deepEqual(small.packets[0], ['ble', { t: 1.7e9, type: 'ADV', who: 'AA:0', name: '=1+1', info: 'says "a, b"\n2020-01-01T not a row, 0', facts: { channel: 37, temperature: '20.5 °C' }, freq: 2.402e9, level: -40.5, raw: '0a0b', seen: 1 }]);
  const many = 60000, reads = [], big = await readPackets(fileOf('monitor-ble-x.csv', head + Array.from({ length: many }, (_, i) => row(i)).join(''), reads), 1000);
  assert.deepEqual([big.whole, big.odd, big.packets.length, big.packets[0][1].seen, big.packets.at(-1)[1].seen], [false, 0, 1000, many - 999, many]); assert.equal(reads.length, 2);      // its end, and the names of the columns
  const old = await readPackets(fileOf('monitor-ble-x.csv', head.replace(',facts', '') + '2026-01-01T00:00:00Z,1,ADV,AA,n,channel 37,2402000000,-40.5,0a\n'), 10); assert.equal(old.bare, true);
  for (const bad of ['a,b\n1,2\n', '', '\x00\x01']) await assert.rejects(readPackets(fileOf('x.csv', bad), 10), /list of packets/); await assert.rejects(readPackets(fileOf('x.json', '{"a":1}'), 10), /list of packets/);
  // what this page exports, of several protocols, comes back
  const db = createDb((k, w) => w === 'AA:1' ? 'my phone' : undefined); db.add('ble', small.packets.map(x => x[1])); db.add('bursts', [{ t: 1.8e9, freq: 433.92e6, width: 5e4, seconds: 0.02, level: -40, above: 20, steady: true }]);
  for (const [name, text] of [['e.csv', exportCsv(db.all)], ['e.json', JSON.stringify(db.all.map(plain))]]) {
    const back = createDb(); for (const [k, p] of (await readPackets(fileOf(name, text), 100)).packets) back.add(k, [p]);
    assert.deepEqual(back.all.map(p => [p.protocol, p.who, p.name, p.label, p.info, p.type, p.level, String(p.facts.channel)]), db.all.map(p => [p.protocol, p.who, p.name, p.label, p.info, p.type, p.level, String(p.facts.channel)]), name);
  }
});
test('rows of a file that make no sense are left out', async () => {
  const { toPacket } = await js('ui/packetfile.js'), r = { time_utc: '2026-01-01T00:00:00.000Z', type: 'x', from: 'A', freq_hz: '1e8', level_dbfs: '-3' };
  assert.equal(toPacket({ ...r, level_dbfs: 'loud' }, 'ble'), null); assert.equal(toPacket({ ...r, time_utc: 'today' }, 'ble'), null); assert.equal(toPacket(r, 'ble')[1].seen, undefined);
  const odd = toPacket({ ...r, raw_hex: '<b>', seen: '-1', facts: '{"a": {"b": 1}, "c": true, "__proto__": 5, "d": 4}' }, 'ble')[1]; assert.deepEqual([odd.raw, odd.seen, odd.facts], ['', undefined, { c: 'true', d: 4 }]);
});
test('saved filters, their colours and names for addresses', async () => {
  const kept = new Map(), was = globalThis.localStorage; Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) } });
  try {
    const { createFilters, createNames } = await js('ui/labels.js'), { compileFilter } = await js('ui/packetfilter.js'), f = createFilters(), p = { who: 'AA', name: 'x', level: -30, facts: {} };
    assert.match(f.put('', 'a'), /name/); assert.match(f.put('a', ' '), /filter first/); assert.match(f.put('a', 'level >'), /not finished/);
    f.put('strong', 'level > -50', 'red'); f.put('mine', 'who == AA', 'blue'); f.put('plain', 'x', 'pink'); assert.equal(f.rule(p).name, 'strong'); f.up('mine'); assert.equal(f.rule(p).name, 'mine'); assert.equal(f.rule({ ...p, who: 'B', level: -90 }), undefined);
    f.merge([{ name: 'mine', filter: 'who == B', color: 'green' }, { name: 'new', filter: 'y' }, { name: 'bad', filter: 'level >' }, null]); assert.deepEqual(createFilters().plain().map(x => [x.name, x.filter, x.color]), [['mine', 'who == B', 'green'], ['strong', 'level > -50', 'red'], ['plain', 'x', ''], ['new', 'y', '']]);
    const n = createNames(); n.set('ble', 'AA', ' my phone '); assert.deepEqual([createNames().get('ble', 'AA'), n.get('wifi', 'AA'), n.of('AA')], ['my phone', undefined, 'my phone']); p.label = n.get('ble', 'AA');
    for (const q of ['phone', 'name == "my phone"', 'x']) assert.equal(compileFilter(q).test({ ...p }), true, q); n.set('ble', 'AA', ''); assert.equal(createNames().all().length, 0);
    kept.set('hackrf-web.names', '{"x":1}'); kept.set('hackrf-web.filters', '7'); assert.deepEqual([createNames().all(), createFilters().plain()], [[], []]);
  } finally { Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: was }); }
});

/** A frame of noise (as one FFT, or the average of some) with signals in it: { f, w, l } in Hz, Hz, dB. */
let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) + 1) / 0x80000001;
function noisy(start, stop, bin, sigs, t, { avg = 1, mode = 'sweep', settings = {} } = {}) {
  const pts = Math.round((stop - start) / bin), f = Float64Array.from({ length: pts }, (_, i) => start + bin * (i + 0.5));
  const dbm = Float32Array.from(f, x => { let n = 0; for (let k = 0; k < avg; k++) n -= Math.log(rnd()); return 10 * Math.log10(n / avg * 1e-7 + sigs.reduce((p, s) => p + (Math.abs(x - s.f) <= Math.max(bin, s.w) / 2 ? 10 ** (s.l / 10) : 0), 0)); });
  return { start, stop, pts, f, dbm, t: t * 1000, mode, unit: 'dB', binWidth: bin, enbw: 1, dcRemoved: false, settings: { lna: 16, vga: 20, amp: false, center: (start + stop) / 2, ...settings } };
}
const FOB = { f: 433.92e6, w: 2e4, l: -40 }, BROAD = { f: 434.5e6, w: 2e5, l: -45 }, RARE = { f: 446.1e6, w: 2e4, l: -45 };
test('signals: noise is none, a signal is one, and one that comes and goes is counted', async () => {
  const { createSignals } = await js('ui/signals.js');
  // the second has the DC spike in it, and nothing else
  for (const make of [k => noisy(1e6, 2001e6, 1e5, [], k), k => noisy(96e6, 104e6, 8e6 / 2048, [{ f: 100e6, w: 1e3, l: -20 }], k, { avg: 4, mode: 'iq' })]) { const s = createSignals(); for (let k = 0; k < 40; k++) s.feed(make(k / 5), 12); assert.equal(s.list.length, 0); }
  const s = createSignals(); for (let k = 0; k < 30; k++) s.feed(noisy(430e6, 450e6, 2e4, k % 3 ? [FOB, BROAD] : [FOB, BROAD, RARE], k / 5), 12);
  const [a, b, c] = s.list.sort((x, y) => x.f - y.f); assert.equal(s.list.length, 3);
  assert.ok(Math.abs(a.f - FOB.f) < 1.5e4 && Math.abs(b.f - BROAD.f) < 1.5e4 && Math.abs(b.width - 2e5) < 4e4 && a.level > -42 && a.level < -35, JSON.stringify([a, b]));
  assert.ok(a.hits === a.looks && c.hits / c.looks > 0.25 && c.hits / c.looks < 0.5, `${c.hits} of ${c.looks}`);
  for (let k = 30; k < 50; k++) s.feed(noisy(431.92e6, 435.92e6, 2e3, [{ ...FOB, f: 433.923e6, w: 4e3 }], k / 5, { mode: 'iq' }), 15);        // a finer look at the same one
  const fine = s.list.filter(x => Math.abs(x.f - FOB.f) < 1e5); assert.equal(fine.length, 1); assert.ok(Math.abs(fine[0].f - 433.923e6) < 2e3 && fine[0].width < 1.5e4); assert.equal(s.list.length, 3, 'the others stay');
});
test('a baseline tells what is new, and only what can be compared', async () => {
  const { createSignals, createTaking, packBaseline, unpackBaseline, mismatch, isNew, signalsCsv } = await js('ui/signals.js'), frame = (sigs, t, o) => noisy(430e6, 450e6, 2e4, sigs, t, o), sorted = s => s.list.sort((x, y) => x.f - y.f);
  const t = createTaking(frame([FOB], 0), 5); for (let k = 0; k < 20; k++) assert.ok(t.add(frame([FOB], k))); assert.equal(t.add(noisy(430e6, 440e6, 2e4, [], 0)), false);
  const b = unpackBaseline(JSON.parse(JSON.stringify(packBaseline(t.base)))); assert.ok(b.level.every((v, i) => Math.abs(v - t.base.level[i]) <= 0.26));
  const s = createSignals(); for (let k = 0; k < 20; k++) s.feed(frame([FOB, BROAD], k / 5), 12, b); assert.deepEqual(sorted(s).map(isNew), [false, true]);
  const other = createSignals(); for (let k = 0; k < 9; k++) other.feed(noisy(433e6, 460e6, 2e4, [FOB, BROAD, { ...RARE, f: 455e6 }], k / 5), 12, b);
  assert.deepEqual(sorted(other).map(x => x.over == null ? null : isNew(x)), [false, true, null]);         // the last is outside of the baseline
  assert.equal(mismatch(b, frame([], 0)), ''); for (const [o, why] of [[{ settings: { lna: 24 } }, /gains/], [{ mode: 'iq' }, /a scan/]]) assert.match(mismatch(b, frame([], 0, o)), why);
  assert.match(mismatch(b, noisy(430e6, 450e6, 1e4, [], 0)), /bin width/); assert.match(mismatch(b, noisy(500e6, 510e6, 2e4, [], 0)), /another part/);
  for (const bad of [null, {}, { ...packBaseline(b), pts: 3 }, { ...packBaseline(b), gains: null }]) assert.equal(unpackBaseline(bad), null);
  assert.match(signalsCsv([{ s: s.list[0], band: 'a, "b"' }]), /\n4339\d+,\d+,-\d+\.\d,.*,"a, ""b"""\n$/);
});
test('what is offered for a signal fits its place and region', async () => {
  const { decodersAt } = await js('ui/monitors.js'), at = (f, r = 'us') => decodersAt(f, r).map(d => `${d.kind} ${d.channel} ${d.freq / 1e6}`);
  assert.deepEqual(at(2437.4e6), ['ble 1 2426', 'zigbee 6 2435', 'wifi 5 2437']); assert.deepEqual(at(98e6), []);
  assert.ok(at(162.475e6).some(x => x.startsWith('same'))); assert.ok(!at(162.475e6, 'eu').some(x => x.startsWith('same')));
  assert.ok(at(433.915e6).includes('fobs 1 433.92')); assert.ok(at(434.4e6).includes('fobs  434.4')); assert.ok(at(1090e6).includes('adsb  1090'));
});
test('stations are kept, found again, and a scan goes through them or by them', async () => {
  const kept = new Map(), was = globalThis.localStorage; Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) } });
  try {
    const { createStations, clean } = await js('ui/stations.js'), { listWindows, channelsIn, scanWindows } = await js('ui/scanplan.js'), s = createStations(), add = (freq, mode, name = '', more) => s.put({ freq, mode, name, squelch: null, ...more });
    add(162.55e6, 'nfm', 'NOAA', { squelch: -60 }); add(98.1e6, 'wfm', 'Rock'); add(98.12e6, 'wfm'); add(162.5475e6, 'nfm');
    assert.deepEqual(createStations().list.map(x => [x.freq, x.name, x.squelch]), [[98.12e6, 'Rock', null], [162.5475e6, 'NOAA', null]]);          // the same ones, with their names
    assert.equal(s.at(162.56e6), null); assert.equal(s.at(98.2e6, 1e5).name, 'Rock'); assert.equal(add(5, 'am'), null);
    s.change(s.list[0], { skip: true, name: 'x'.repeat(99) }); assert.ok(s.list[0].skip && s.list[0].name.length === 60); s.merge([{ freq: 98.1e6, mode: 'am' }, { freq: 120e6, mode: 'am' }, null, { freq: 'x' }]); assert.deepEqual(s.list.map(x => x.freq), [98.12e6, 120e6, 162.5475e6]);
    for (const bad of [null, 7, {}, { freq: 1e8 }, { freq: 7e9, mode: 'am' }, { freq: 1e8, mode: 'ssb' }]) assert.equal(clean(bad), null);
    const list = [98.1e6, 99.9e6, 101.3e6, 118.7e6, 162.4e6, 162.55e6].map((freq, i) => ({ freq, mode: i === 1 ? 'nfm' : i === 3 ? 'am' : 'wfm' }));
    for (const rate of [2e6, 8e6, 20e6]) {
      const w = listWindows(list, rate); assert.deepEqual(w.flatMap(x => x.freqs).sort((a, b) => a - b), list.map(x => x.freq));
      for (const x of w) for (const f of x.freqs) { assert.ok(Math.abs(f - x.center) <= (rate - 200e3) / 2, `${f} in ${x.center}`); assert.ok(Math.abs(f - x.center) > 0.02 * rate, 'not on the DC spike'); assert.equal(list.find(y => y.freq === f).mode, x.mode); }
      const centers = w.map(x => x.center); assert.equal(centers.filter((c, i) => c !== centers[i - 1]).length, new Set(centers).size);
    }
    const [w] = scanWindows(98.1e6, 99.1e6, 2e5, 8e6); assert.deepEqual(channelsIn(w, 2e5, [98.52e6]), [98.1e6, 98.3e6, 98.7e6, 98.9e6, 99.1e6]);
  } finally { Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: was }); }
});
test('turns are those the Monitor can do, in every region', async () => {
  const { readyMade, cleanList, channelOf } = await js('ui/rounds.js'), { MONITORS } = await js('ui/monitors.js');
  for (const r of ['us', 'eu']) for (const [name, turns] of Object.values(readyMade(r))) for (const x of turns) assert.ok(x && x.freq > 1e6 && (channelOf(x, r) !== '' || MONITORS[x.kind].freq), `${r} ${name} ${JSON.stringify(x)}`);
  assert.deepEqual(cleanList([{ kind: 'wifi', freq: 2437e6, secs: 7 }, { kind: 'meteor', freq: 137.9e6 }, { kind: 'bursts', freq: 1e8 }, { kind: 'constructor', freq: 1e8 }, { kind: 'ble' }, null]), [{ kind: 'wifi', freq: 2437e6, width: null, secs: 10 }]);
  assert.equal(channelOf({ kind: 'wifi', freq: 2437e6 }, 'us'), '5'); assert.equal(channelOf({ kind: 'fobs', freq: 390e6 }, 'us'), '');
});
test('the steps of a run, and what cannot be stepped', async () => {
  const { toValues, lasts, span, VARY } = await js('ui/runform.js');
  assert.deepEqual(toValues('vga', 10, 16, 2), [10, 12, 14, 16]); assert.deepEqual(toValues('lna', 40, 24, 8), [40, 32, 24]); assert.deepEqual(toValues('freq', 98.1, 98.3, 0.1), [98.1e6, 98.2e6, 98.3e6]);
  assert.deepEqual(toValues('sample_rate', 4, 2, NaN), [4e6, 3e6, 2.5e6, 2e6]); assert.deepEqual(toValues('baseband_bw', 1.75, 2.5, 0), [1.75e6, 2.5e6]);
  for (const [k, v] of Object.entries(VARY)) assert.ok(toValues(k, ...v.start).length > 3, k);
  for (const bad of [['vga', 1, 9, 2], ['vga', 0, 64, 2], ['lna', 0, 40, 5], ['freq', 1, 6000, 0.1], ['freq', 0.5, 2, 0.5], ['freq', 1, 5, 0], ['freq', NaN, 5, 1], ['baseband_bw', 1, 1.5, 1]]) assert.throws(() => toValues(...bad), Error, bad.join());
  assert.equal(Math.round(lasts({ kind: 'record', count: 5, seconds: 10, every: 60, wait: 0, settle: 1 })), 252); assert.equal(span(252), '4 min');
});
test('two files are compared: traces, averages, steps, and what does not fit', async () => {
  const { readCurve, apart, changed, stepsCsv, outcome } = await js('ui/runform.js'), { csvBlob } = await js('ui/export.js'), { createRecorder } = await js('ui/recorder.js'), { inCsv } = await js('ui/details.js');
  const sw = (add, n = 100) => ({ t: 1e12, start: 98e6, stop: 99e6, pts: n, unit: 'dBFS', method: 'iq', f: Float64Array.from({ length: n }, (_, i) => 98e6 + (i + 0.5) * 1e6 / n), dbm: Float32Array.from({ length: n }, (_, i) => -80 + add + (i === 40 && add ? 20 : 0)) });
  const a = readCurve(await inCsv(csvBlob(sw(0)), { x: 1 }).text()), b = readCurve(await csvBlob(sw(3)).text()); assert.equal(a.unit, 'dBFS'); assert.equal(a.x.length, 100); assert.equal(apart(a, b), '');
  const c = changed(a, b); assert.ok(Math.abs(c.mid - 3) < 0.01 && Math.abs(c.most - 23) < 0.01 && c.at === 98.405e6);
  const fine = changed(a, readCurve(await csvBlob(sw(3, 1000)).text())); assert.ok(Math.abs(fine.mid - 3) < 0.01);      // another resolution
  const rec = createRecorder(); rec.start(); rec.addSweep(sw(0)); rec.addSweep(sw(10)); const many = readCurve(await rec.sweepsCsv().text()); assert.match(many.note, /2 frames/); assert.ok(Math.abs(many.y[0] + 72.6) < 0.1);
  const run = { kind: 'steps', vary: 'vga', of: 3, n: 3, ended: 'done', rows: [[10, -50, 5], [20, -40, null], [30, -30, 25]].map(([value, level, snr]) => ({ value, level, snr, noise: -60, peak: 9, clipped: value === 30 ? 0.2 : 0, t: 1e9 })) };
  const s = readCurve(await stepsCsv(run).text()); assert.deepEqual([s.kind, s.vary, s.x, s.snr], ['steps', 'vga', [10, 20, 30], [5, null, 25]]); assert.match(outcome(run), /Clearest at 10 dB/);        // not where it clipped
  assert.match(apart(a, s), /run in steps/); assert.match(apart(a, { ...a, unit: 'dB' }), /dBFS/); assert.match(apart(a, { ...a, x: a.x.map(x => x + 5e6) }), /no frequencies/);
  assert.equal(readCurve('a,b\n1,2\n'), null); assert.equal(readCurve(''), null);
});
test('the line that says how an export was made is not a row of it', async () => {
  const { readPackets } = await js('ui/packetfile.js'), { inCsv, FORMAT } = await js('ui/details.js'), rows = 'time_utc,protocol,type,from,freq_hz,level_dbfs\n2026-01-01T00:00:00Z,Wi-Fi,beacon,AA,2437000000,-40\n2026-01-01T00:00:01Z,Wi-Fi,beacon,"B, ""C""",2437000000,-41\n';
  const all = new Uint8Array(await inCsv(new Blob([rows]), { format: FORMAT, version: 1, experiment: { notes: 'a 5" whip, tilted\nand more' }, list: [1, 2, 3] }).arrayBuffer());
  const got = await readPackets({ name: 'x.csv', bytes: all.length, read: async (at, n) => all.slice(at, at + n).buffer }, 100);
  assert.equal(got.packets.length, 2); assert.equal(got.odd, 0); assert.equal(got.packets[1][1].who, 'B, "C"');
});
test('sound with two channels is played as two', async () => {
  const { createPlayer } = await js('ui/player.js'), made = [], node = { connect() {}, start() {}, gain: {} };
  globalThis.AudioContext = class { currentTime = 0; destination = {}; createGain() { return node; } resume() {} createBufferSource() { return { ...node }; } createBuffer(n, count, rate) { const b = { duration: count / rate, data: Array.from({ length: n }, () => new Float32Array(count)), getChannelData: c => b.data[c] }; made.push(b); return b; } };
  try { const p = createPlayer(); p.start(); p.play({ count: 2, channels: 2, sample_rate: 48000, pcm: Int16Array.of(16384, -16384, 8192, 0) }); p.play({ count: 2, sample_rate: 48000, pcm: Int16Array.of(3277, 0) }); } finally { delete globalThis.AudioContext; }
  assert.deepEqual(made.map(b => b.data.map(d => Array.from(d))).slice(0, 1), [[[0.5, 0.25], [-0.5, 0]]]); assert.equal(made[1].data.length, 1);
});
test('a channel from close by: its frame, the eye and the sound are drawn', async () => {
  const { parseBinaryFrame } = await js('device/bridge-link.js'), { renderEye, renderSound } = await js('plot/closer.js'), n = 320, per = 16, head = new TextEncoder().encode(JSON.stringify({ kind: 'zoom', points: 3, wave: 'fm', power: -20, eye: { count: n, per_symbol: per, first: 0.25, symbols: 20, symbol_rate: 9600, found: true } }).padEnd(260));
  const buf = new ArrayBuffer(4 + head.length + 4 * (3 + n)); new DataView(buf).setUint32(0, head.length, true); new Uint8Array(buf, 4).set(head); const body = new Float32Array(3 + n).map((_, i) => i < 3 ? -50 - i : 5e3 * Math.sin(i)); new Uint8Array(buf, 4 + head.length).set(new Uint8Array(body.buffer));
  const z = parseBinaryFrame(buf); assert.deepEqual(Array.from(z.level), [-50, -51, -52]); assert.equal(z.wavePoints.length, n); assert.equal(z.power, -20);
  const was = globalThis.getComputedStyle, doc = globalThis.document, said = [], xs = []; globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' }); globalThis.document = { documentElement: {} };
  const ctx = new Proxy({}, { get: (o, k) => k in o ? o[k] : k === 'measureText' ? s => ({ width: 6 * s.length }) : k === 'fillText' ? s => said.push(String(s)) : k === 'lineTo' || k === 'moveTo' ? (x, y) => { assert.ok(Number.isFinite(x) && Number.isFinite(y)); if (k === 'lineTo') xs.push(x); } : () => {}, set: (o, k, v) => { o[k] = v; return true; } });
  try {
    renderEye(ctx, 500, 300, z, 5); assert.ok(said.some(s => /9.6 thousand symbols\/s, found · 20 of them · 5 s ago/.test(s))); assert.ok(Math.max(...xs) <= 485 + 30);
    for (const [secs, have] of [[0.02, 48000], [10, 48000], [0.005, 100]]) for (const c of [1, 2]) renderSound(ctx, 500, 300, { data: Array.from({ length: c }, () => new Float32Array(48000).map((_, i) => Math.sin(i / 9))), at: 60000, have }, 4800, secs);
    assert.ok(said.includes('left in front, right behind'));
  } finally { globalThis.getComputedStyle = was; globalThis.document = doc; }
});

test('new signals, bad conditions, steps and what a recording holds', async () => {
  const { SIGNALS, fieldsOf, plan, impairOf, contents, stepsOf, numbers, onReceiver, sentName } = await js('ui/txform.js'), usual = k => Object.fromEntries(SIGNALS[k].fields.map(f => [f[0], String(f[3])])), common = { freq: 433.92e6, once: false, pause: 0, amplitude: 64, sample_rate: 0, offset: 0 };
  const custom = (modulation, more) => plan('custom', { ...usual('custom'), modulation, ...more }, common).params.signal, choices = SIGNALS.custom.fields[0][4]; assert.equal(choices.length, 23);
  for (const [m] of choices) { const s = custom(m), p = { freq: 1e8, params: { signal: s } }; assert.ok(!/NaN|undefined/.test(onReceiver(p)), m); assert.notEqual(sentName(s), s.kind, m); }
  assert.deepEqual(custom('ofdm'), { kind: 'ofdm', width: 100e3, carriers: 12, modulation: 'qpsk', sample_rate: 2e6 }); assert.deepEqual(custom('pulse', { length: '100', period: '10' }), { kind: 'pulse', length: 1e-4, period: 0.01, sample_rate: 2e6 });
  assert.equal(custom('noise').notch, undefined); assert.equal(custom('noise', { notch: '20' }).notch, 20e3); assert.equal(custom('comb', { carriers: '11', spacing: '1000' }).sample_rate, 20e6); assert.equal(custom('qam64').rolloff, 0.35); assert.equal(custom('gmsk').rolloff, undefined); assert.equal(custom('fsk4').deviation, 5000);
  const ble = plan('ble', { text: 'x', channel: '39', every: '0.2' }, common); assert.equal(ble.freq, 2480e6); assert.deepEqual(ble.params.signal, { kind: 'ble', text: 'x', channel: 39, every: 0.2 }); assert.equal(plan('lora', usual('lora'), common).params.signal.width, 125e3); assert.equal(plan('aprs', { ...usual('aprs'), call: 'w1aw' }, common).params.signal.call, 'W1AW');
  assert.deepEqual(plan('sound', { mode: 'nfm', ctcss: '', from: '0', seconds: '5' }, { ...common, sound: 'a.wav', fade: 0.1 }).params, { sound: 'a.wav', mode: 'nfm', from: 0, seconds: 5, amplitude: 64, fade: 0.1, once: false }); assert.ok(!fieldsOf('sound', '', 'am').some(f => f[0] === 'ctcss')); assert.throws(() => plan('sound', usual('sound'), common), /WAV/);
  const cut = plan('file', { from: '1', seconds: '2' }, { ...common, file: 'a.iq', channel: { offset: -5e5, width: 25e3 }, offset: 1e5, impair: { snr: 3 } }).params; assert.deepEqual([cut.channel, cut.impair], [{ offset: -5e5, width: 25e3, to: 1e5 }, { snr: 3 }]); assert.equal('impair' in plan('fm', usual('fm'), { ...common, impair: {} }).params, false);
  assert.deepEqual(impairOf({ snr: '10', cfo: '', interferer: ' ', interferer_offset: '5' }), { snr: 10 }); assert.deepEqual(impairOf({ interferer: '-3', interferer_offset: '5' }), { interferer: -3, interferer_offset: 5000 }); assert.throws(() => impairOf({ snr: '99' }), /Signal to noise/);
  assert.deepEqual(stepsOf(430, 431, 0.25), [430, 430.25, 430.5, 430.75, 431]); assert.deepEqual(stepsOf(20, 0, 10), [20, 10, 0]); assert.deepEqual(stepsOf(0.1, 0.3, 0.1), [0.1, 0.2, 0.3]); assert.throws(() => stepsOf(0, 1000, 1), /1001 steps/); assert.throws(() => stepsOf(0, 1, 0), /more than 0/); assert.throws(() => stepsOf(NaN, 1, 1));
  const seen = (found, more) => contents({ found, total: found.length, looked: ['aprs'], skipped: [], seconds: 2, ...more }), one = { decode: 'aprs', type: 'status', who: 'W1AW', name: '', info: 'says Hi' };
  assert.deepEqual(seen([one, one]).lines, ['APRS: status, W1AW, says Hi (2 times)']); assert.match(seen([one]).note, /can be more/); assert.match(seen([]).note, /^Nothing recognised\. Looked for APRS in 2 s\./); assert.match(seen([], { looked: [] }).note, /no decoder/); assert.match(seen([], { skipped: [{ decode: 'wifi', why: 'needs 20 MHz' }] }).note, /Wi-Fi \(needs 20 MHz\)/);
  assert.ok(numbers(plan('fm', usual('fm'), common), { peak: 64, crest: 3.2, occupied: 1e4, sample_rate: 2e6, from: 0, to: 1, seconds: 1 }, { txvga: 0 }).some(r => r[0] === 'Crest factor' && r[1] === '3.2 dB'));
});

test('the box over a recording is dragged by its edges, its middle, or drawn anew', async () => {
  const { drag } = await js('ui/txfall.js'), box = { l: 0.2, r: 0.4, t: 0.5, b: 0.7 }, at = (x, y) => ({ x, y }), near = (a, b) => { for (const k of 'lrtb') assert.ok(Math.abs(a[k] - b[k]) < 1e-9, `${k}: ${a[k]} ${b[k]}`); };
  near(drag(box, 'new', at(0.9, 0.8), at(0.6, 0.1)), { l: 0.6, r: 0.9, t: 0.1, b: 0.8 }); near(drag(box, 'move', at(0.3, 0.6), at(1, 0)), { l: 0.8, r: 1, t: 0, b: 0.2 }); near(drag(box, 'lb', at(0.2, 0.7), at(0.1, 0.9)), { l: 0.1, r: 0.4, t: 0.5, b: 0.9 });
  near(drag(box, 'l', at(0.2, 0), at(0.9, 0)), { l: 0.396, r: 0.4, t: 0.5, b: 0.7 }); near(drag(box, 'new', at(0.1, 0.5), at(0.5, 0.6), true), { l: 0.1, r: 0.5, t: 0, b: 1 });
});

test('ideal points, the parts that labels name, and the box over them', async () => {
  const { idealPoints } = await js('plot/closer.js'), { boxOf } = await js('ui/txfall.js'), { onReceiver } = await js('ui/txform.js');
  for (const [m, n] of [['bpsk', 2], ['qpsk', 4], ['pi4dqpsk', 4], ['psk8', 8], ['qam16', 16], ['qam64', 64], ['qam256', 256]]) { const p = idealPoints(m); assert.equal(p.length, n); assert.ok(Math.abs(p.reduce((s, [a, b]) => s + a * a + b * b, 0) / n - 1) < 1e-9, m); assert.equal(new Set(p.map(q => q.map(v => v.toFixed(6)).join())).size, n); }
  const o = { center: 100e6, sample_rate: 2e6, seconds: 4 }; assert.deepEqual(boxOf({ from: 1, seconds: 2, f_min: 99.5e6, f_max: 100.5e6, label: 'x' }, o), { l: 0.25, r: 0.75, t: 0.25, b: 0.75, name: 'x' }); assert.deepEqual(boxOf({ from: 3, seconds: 9, f_min: null, f_max: null, label: '' }, o), { l: 0.75, r: 1, t: 0, b: 1, name: '' });
  const says = modulation => onReceiver({ freq: 1e8, params: { signal: { kind: 'digital', modulation, symbol_rate: 1e4, rolloff: 0.2 } } }); assert.match(says('dqpsk'), /as QPSK, roll-off 0\.2/); assert.match(says('qam64'), /as 64-QAM/); assert.match(says('oqpsk'), /no demodulator/);
});

test('a name from the air comes back from a file as it was', async () => {
  const { toCsv, cell } = await js('ui/packets.js'), { exportCsv } = await js('ui/packetdb.js'), { readPackets, csvRows } = await js('ui/packetfile.js');
  const names = ['=1+1', "'=1+1", "''=1+1", '-5', "'-5", '-x', '+49 170', '@home', "'quoted'", 'a,b', 'say "hi"', 'one\rtwo', 'one\r\ntwo', '\r', 'tab\there', ' spaces ', 'nul\u0000bell\u0007', 'ä€😀', '#5', 'x'.repeat(9000)];
  for (const n of names) { const c = cell(n), back = csvRows(`${c}\n`)[0][0]; assert.equal(/^'+[=+\-@]/.test(back) ? back.slice(1) : back, n); if (/^[=+@]/.test(n)) assert.match(c, /^"?'/); }
  const pkts = names.map((name, i) => blePacket({ t: i + 1, name, seen: 1, protocol: 'BLE', kind: 'ble', raw: 'ab'.repeat(4000) }));
  const { plain } = await js('ui/packetdb.js'), exact = [toCsv(pkts, false, false), exportCsv(pkts, false)];
  for (const text of exact) { const [head, ...rows] = csvRows(text); assert.equal(head.at(-1), 'as_received'); assert.deepEqual(rows.map(r => r[head.indexOf('name')]).sort(), [...names].sort()); }
  { const text = JSON.stringify(pkts.map(plain)), bytes = new TextEncoder().encode(text), got = await readPackets({ name: 'ble.json', bytes: bytes.length, read: async (o, n) => bytes.slice(o, o + n).buffer }, 1000); assert.deepEqual(got.packets.map(([, p]) => p.name), names); }
  for (const text of [toCsv(pkts), exportCsv(pkts), ...exact]) { const bytes = new TextEncoder().encode(text), got = await readPackets({ name: 'monitor-ble-x.csv', bytes: bytes.length, read: async (o, n) => bytes.slice(o, o + n).buffer }, 1000); assert.deepEqual(got.packets.map(([, p]) => p.name), names); assert.equal(got.odd, 0); assert.ok(got.packets.every(([, p]) => p.raw.length === 8000 && !('as received' in p.facts))); }
});

test('a fact is found under its own name, also where the page has a name like it', async () => {
  const { compileFilter } = await js('ui/packetfilter.js'), hit = (f, p) => { const c = compileFilter(f); assert.equal(c.error, ''); return c.test(p); };
  const pager = { kind: 'pager', protocol: 'Pager', who: '2029568', freq: 930e6, level: -40, raw: '', facts: { length: 24 } }, burst = { kind: 'bursts', protocol: 'Burst', who: '433.92 MHz', freq: 433.92e6, seconds: 0.03, level: -40, raw: '', facts: {} };
  assert.ok(hit('length > 20', pager) && !hit('length > 30', pager)); assert.ok(hit('length > 20', burst) && !hit('length > 40', burst) && hit('length == 30 ms', burst));
  assert.ok(hit('bytes == 12', { ...pager, facts: { bytes: 12 } })); assert.ok(hit('address == 5', { ...pager, facts: { address: '5' } }));
  const long = { ...pager, who: '4297068542' }; assert.ok(hit('who == 4297068542', long) && !hit('who == 4297068543', long) && hit('who != 4297068543', long));
});

test('a script asks for the release it was made with', async () => {
  const { script } = await js('ui/pyscript.js'), job = { kind: 'monitor', decode: 'ble', center: 2426e6, sample_rate: 4e6, lna: 0, vga: 0, amp: false, seconds: 5 };
  assert.match(script(job, { made: '1.0.0 on 2026-01-01' }).text, /hackrf-web @ git\+https:\/\/github.com\/LC-Linkous\/hackrf-web@v1\.0\.0#subdirectory=bridge/);
  assert.match(script(job, { made: '1.1.0.dev0 on 2026-01-01' }).text, /hackrf-web#subdirectory=bridge/);
});

test('the symbol rate that is asked for is the one that is sent', async () => {
  const { SIGNALS, plan, numbers } = await js('ui/txform.js'), usual = Object.fromEntries(SIGNALS.digital.fields.map(f => [f[0], String(f[3])])), common = { freq: 433.92e6, once: false, pause: 0, amplitude: 64, sample_rate: 0, offset: 0 };
  for (const kbd of [115.2, 9.6, 10, 270.833, 4.8]) {
    const s = plan('digital', { ...usual, symbol_rate: String(kbd) }, common).params.signal, per = s.sample_rate / s.symbol_rate;
    assert.ok(Math.abs(per / Math.round(per) - 1) < 1e-6 && Math.round(per) % 2 === 0 && s.sample_rate >= 2e6 && s.sample_rate <= 20e6, `${kbd}: ${s.sample_rate}`);
  }
  const p = plan('digital', { ...usual, symbol_rate: '115.2' }, { ...common, sample_rate: 2e6 });
  assert.match(JSON.stringify(numbers(p, { crest: 1, made: { symbol_rate: 117647, sample_rate: 2e6 }, seconds: 1 }, { txvga: 0, amp: false, amplitude: 64 })), /117\.647 kBd/);
});

test('every signal has a tile, and says what it is in a sequence', async () => {
  const { GROUPS, SIGNALS, describe } = await js('ui/txform.js'); assert.deepEqual(GROUPS.flatMap(g => g[1]).sort(), Object.keys(SIGNALS).sort());
  const row = (prepare, more) => describe({ prepare, freq: 433.92e6, txvga: 10, amp: false, ...more });
  assert.deepEqual(row({ signal: { kind: 'digital', modulation: 'qpsk', symbol_rate: 5e4 }, amplitude: 64, impair: { snr: 0 } }), { name: 'QPSK', more: '50 kBd, S/N 0 dB', at: '433.92', level: 'VGA 10, DAC 64' });
  assert.deepEqual(row({ signal: { kind: 'chirp', width: 10e6, period: 0.01 }, amplitude: 1 }, { freq: 435e6, amp: true }), { name: 'Sweep', more: '10 ms', at: '430 to 440', level: 'VGA 10 + amplifier, DAC 1' });
  assert.deepEqual(row({ file: 'a.iq', channel: { offset: 0, width: 25e3, to: 1e5 } }), { name: 'Recording', more: 'a.iq, one channel, 25.0 kHz', at: '434.02', level: 'VGA 10' }); assert.equal(row({ sound: 'a.wav', amplitude: 5, impair: { cfo: 1 } }).more, 'a.wav, bad conditions'); assert.equal(row({ signal: { kind: 'carrier' }, amplitude: 5 }).name, 'Carrier');
});
