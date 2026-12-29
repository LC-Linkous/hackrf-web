// The page's own arithmetic, without a browser: node --test tests/page.test.mjs
// SPDX-License-Identifier: GPL-2.0-only
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('nothing from outside goes in as HTML', () => {
  const main = root('web/js/main.js');
  for (const m of main.matchAll(/(\S+)\.innerHTML\s*=/g)) assert.match(m[1], /'(presetSel|sampleRate|fftSize)'/, m[0]);
});

test('page and bridge carry the same version', () => {
  const page = /APP_VERSION = '([^']+)'/.exec(root('web/js/main.js'))[1], bridge = /^version = "([^"]+)"/m.exec(root('bridge/pyproject.toml'))[1];
  assert.equal(page, bridge);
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
  assert.equal(docUrl('protocol', '192.168.1.50'), docUrl('protocol', '127.0.0.1'));
});

test('every control the script uses is on the page, once', () => {
  const ids = [...root('web/index.html').matchAll(/ id="([\w-]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const [, id] of root('web/js/main.js').matchAll(/\$\('([\w-]+)'\)/g)) assert.ok(ids.includes(id), id);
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
  assert.equal(startAt(10, 9.9), 10.25); assert.equal(startAt(10, 11.5), 10.25);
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
  const { addRow, squeeze, WATERFALL_ROWS } = await js('plot/waterfall.js'), rows = [];
  for (let i = 0; i < 12 * 120; i++) addRow(rows, Float32Array.of(-90, i === 1000 ? -10 : -90), i * 1000 / 12, 60);
  assert.ok(rows.length <= WATERFALL_ROWS && rows.length > 500); const span = (rows[0].end - rows.at(-1).t) / 1000; assert.ok(span > 58 && span <= 61, span);
  assert.equal(Math.max(...rows.map(r => r[1])), -10); const few = squeeze(rows, 50); assert.equal(few.length, 50); assert.equal(Math.max(...few.map(r => r[1])), -10);
});

test('the constellation is enlarged only as far as the signal fits', async () => {
  const { zoomFor } = await js('plot/iq.js'), snap = v => ({ count: 1000, iq: Int8Array.from({ length: 2000 }, (_, i) => i % 2 ? v : -v) });
  assert.deepEqual([3, 7, 14, 40, 127].map(v => zoomFor(snap(v))), [16, 16, 8, 2, 1]);
});

test('setups are saved without what must not travel, and odd ones are refused', async () => {
  const { make, parse, putField, FIELDS } = await js('ui/configs.js'), html = root('web/index.html');
  for (const id of FIELDS) assert.ok(html.includes(`id="${id}"`), id);
  for (const id of ['amp', 'txEnable', 'txAmp', 'txFreq', 'pagerText', 'bridgeToken', 'bridgeAddr']) assert.ok(!FIELDS.includes(id), id);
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
