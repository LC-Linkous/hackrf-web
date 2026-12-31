// packetfilter.js — display filters for the packet list, written the way Wireshark does.
// SPDX-License-Identifier: GPL-2.0-only
//
//   level > -40 && channel == 6        type == beacon or name contains "guest"
//   !(who == 1A:3C:06:54:7A:C8)        temperature >= 20        says matches "^hops"
//   protocol in {BLE, Wi-Fi}           new == yes: the first packet of each sender
//
// Without an operator it is a plain search in everything the packet says.

const ALIAS = { from: 'who', address: 'who', sender: 'who', src: 'who', says: 'info', count: 'seen', frequency: 'freq', length: 'seconds', bytes: 'raw', proto: 'protocol' };
const UNITS = { ghz: 1e9, mhz: 1e6, khz: 1e3, hz: 1, s: 1, ms: 1e-3 };
const PLAIN = { freq: 1e6, width: 1e3, seconds: 1e-3 };     // what a number without a unit means there: MHz, kHz, ms
const TOKEN = /\s*(?:"((?:[^"\\]|\\.)*)"|(&&|\|\||==|!=|>=|<=|[><~!()])|([^\s"()&|=!<>~{},]+)|([{},]))/y;
const OPS = new Set(['==', '!=', '>', '<', '>=', '<=', '~', 'contains', 'matches', 'eq', 'ne', 'gt', 'lt', 'ge', 'le', 'in']);
const SAME = { eq: '==', ne: '!=', gt: '>', lt: '<', ge: '>=', le: '<=', '~': 'matches' };

// A packet has more on it, for the page's own use: a fact of the same name must win over that.
const OWN = new Set(['who', 'name', 'type', 'info', 'raw', 'freq', 'width', 'seconds', 'level', 'above', 'best', 'seen', 'protocol', 'new', 'steady']);
/** What a packet has under a name: one of its own fields, or one of its facts (spaces as _). */
export function fieldOf(p, name) {
  const n = name.toLowerCase(), own = ALIAS[n] || n;
  if (n in ALIAS) { const f = factOf(p, n); if (f !== undefined) return f; }       // `length` is a pager's, if it has one
  if (own === 'name' && p.label) return p.label;                 // what you call it
  if (OWN.has(own) && Object.hasOwn(p, own)) return p[own];
  if (own === 'channel' && p.channel != null) return p.channel;
  return factOf(p, name);
}
function factOf(p, name) {
  if (!p.facts) return; if (Object.hasOwn(p.facts, name)) return p.facts[name];
  const n = name.toLowerCase(); for (const [k, v] of Object.entries(p.facts)) if (k.toLowerCase().replaceAll(' ', '_') === n) return v;
}
const textOf = p => p._text ??= [p.protocol, p.who, p.label, p.name, p.type, p.info, p.raw, ...Object.entries(p.facts || {}).map(([k, v]) => `${k} ${v}`)].filter(Boolean).join('\n').toLowerCase();

function compare(name, op, raw) {
  const want = raw.toLowerCase(), m = /^([-+]?\d*\.?\d+(?:e[-+]?\d+)?)\s*([a-z%°]*)/i.exec(raw), key = ALIAS[name.toLowerCase()] || name.toLowerCase();
  const bare = m && m[0].length === raw.length ? parseFloat(m[1]) : NaN, scaled = bare * (key in PLAIN ? UNITS[m?.[2].toLowerCase()] || PLAIN[key] : 1), alias = name.toLowerCase() in ALIAS;
  if (op === 'contains') return p => { const v = fieldOf(p, name); return v != null && String(v).toLowerCase().includes(want); };
  if (op === 'matches') { let re; try { re = new RegExp(raw, 'i'); } catch { throw new Error(`"${raw}" is not a pattern`); } return p => { const v = fieldOf(p, name); return v != null && re.test(String(v)); }; }
  if (!['==', '!='].includes(op) && Number.isNaN(bare)) throw new Error(`${name} ${op} needs a number`);
  if (key === 'protocol') { const plain = x => String(x ?? '').toLowerCase().replace(/[^a-z0-9]/g, ''), w = plain(raw); return p => (plain(p.protocol) === w || p.kind === w) === (op === '=='); }
  return p => {
    const v = fieldOf(p, name); if (v == null) return false; const number = alias && factOf(p, name) !== undefined ? bare : scaled;
    if (key === 'who' && (op === '==' || op === '!=')) return (String(v).toLowerCase() === want) === (op === '==');       // an address is a name, also if it has digits only
    const have = typeof v === 'number' ? v : /^[-+]?\d*\.?\d+(?![\w:.])/.test(v) ? parseFloat(v) : NaN;
    if (!Number.isNaN(number) && !Number.isNaN(have)) {
      // equal as far as it is shown: 433.92 is 433.92 MHz, whatever the last Hz says
      const near = Math.abs(have - number) <= (key === 'freq' ? 500 : Math.abs(number) * 1e-9);
      return op === '==' ? near : op === '!=' ? !near : op === '>' ? have > number : op === '<' ? have < number : op === '>=' ? have >= number : have <= number;
    }
    if (op === '==' || op === '!=') return (String(v).toLowerCase() === want) === (op === '==');
    return false;
  };
}

function tokensOf(text) {
  const out = []; TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const from = TOKEN.lastIndex, m = TOKEN.exec(text);
    if (!m) { TOKEN.lastIndex = text.length; if (text.slice(from).trim()) out.push({ bad: text.slice(from).trim(), from, to: text.length }); break; }
    out.push({ ...(m[1] != null ? { value: m[1].replace(/\\(.)/g, '$1') } : m[2] ? { sign: m[2] } : m[4] ? { sign: m[4] } : { word: m[3] }), from, to: TOKEN.lastIndex });
  }
  return out;
}
const is = (t, ...any) => !!t && any.some(x => t.sign === x || t.word?.toLowerCase() === x);
const isOp = t => !!t && (OPS.has(t.sign) || OPS.has(t.word?.toLowerCase()));
/** "Rock and Roll" or an address is a search, not an expression. */
const structured = tokens => tokens.some((t, i) => is(t, '&&', '||') && !t.word || (i > 0 && isOp(t) && tokens[i + 1] && (!is(t, 'in') || tokens[i + 1].sign === '{'))) || (is(tokens[0], '!', 'not') && !!tokens[1]);

/** → { test(packet), error }. An error keeps nothing out, so that half a filter doesn't empty the list. */
export function compileFilter(text) {
  text = text.trim();
  if (!text) return { test: () => true, error: '' };
  const tokens = tokensOf(text);
  if (!structured(tokens)) {
    if (tokens.some(t => OPS.has(t.sign))) return { test: () => true, error: 'Something is missing: try level > -40' };
    const want = (tokens.length === 1 && tokens[0].value != null ? tokens[0].value : text).toLowerCase(); return { test: p => textOf(p).includes(want), error: '' };
  }
  let i = 0;
  const either = () => { let a = both(); while (is(tokens[i], '||', 'or')) { i++; const b = both(), was = a; a = p => was(p) || b(p); } return a; };
  const both = () => { let a = one(); while (is(tokens[i], '&&', 'and')) { i++; const b = one(), was = a; a = p => was(p) && b(p); } return a; };
  const one = () => {
    const t = tokens[i++]; if (!t) throw new Error('Something is missing at the end');
    if (is(t, '!', 'not')) { const a = one(); return p => !a(p); }
    if (t.sign === '(') { const a = either(); if (tokens[i++]?.sign !== ')') throw new Error('A ) is missing'); return a; }
    if (t.sign || t.bad) throw new Error(`"${t.sign || t.bad}" is in the wrong place`);
    const op = tokens[i]?.sign && OPS.has(tokens[i].sign) ? tokens[i].sign : OPS.has(tokens[i]?.word?.toLowerCase()) ? tokens[i].word.toLowerCase() : '';
    if (!op) { const name = t.word, want = (t.value ?? t.word).toLowerCase(); return p => (name && fieldOf(p, name) != null) || textOf(p).includes(want); }
    i++;
    if (op === 'in') {
      if (tokens[i++]?.sign !== '{') throw new Error(`After "in" come values in { }`);
      const any = []; for (;;) { const v = tokens[i++]; if (v?.sign === '}') break; if (v?.sign === ',') continue; if (!v || v.sign || v.bad) throw new Error('A } is missing'); any.push(compare(t.word ?? t.value, '==', v.value ?? v.word)); }
      return p => any.some(f => f(p));
    }
    const v = tokens[i++], value = v?.value ?? v?.word; if (value == null) throw new Error(`What should ${t.word ?? t.value} be compared with?`);
    // a value may go on after a space, when it is a unit: 433.92 MHz
    const unit = tokens[i]?.word?.toLowerCase() in UNITS && /^[-+\d.]+$/.test(value) ? tokens[i++].word : '';
    return compare(t.word ?? t.value, SAME[op] || op, value + unit);
  };
  try { const test = either(); if (i < tokens.length) throw new Error(`Put && or || before "${tokens[i].value ?? tokens[i].word ?? tokens[i].sign ?? tokens[i].bad}"`); return { test, error: '' }; }
  catch (e) { return { test: () => true, error: e.message }; }
}

/** The filter for one value, and that filter added to another. */
export const quoted = v => /^[\w.:+-]+$/.test(v) && !OPS.has(v.toLowerCase()) && !/^(and|or|not)$/i.test(v) ? v : `"${String(v).replace(/[\\"]/g, '\\$&')}"`;
const nameOf = n => n.replaceAll(' ', '_');
export const only = (name, value, not = false) => not ? `!(${nameOf(name)} == ${quoted(String(value))})` : `${nameOf(name)} == ${quoted(String(value))}`;
export const also = (filter, more) => !filter.trim() || compileFilter(filter).error ? more : [...clauses(filter).map(c => c.src), more].join(' && ');

/**
 * A filter as the parts that && joins: [{ src, field, values, not }, { src, field, op, number }, { src }].
 * field: the part is about one field only, so that tick boxes can show it, and change it.
 */
export function clauses(text) {
  text = text.trim(); if (!text || compileFilter(text).error) return [];
  const tokens = tokensOf(text);
  if (!structured(tokens)) return [{ src: tokens.length === 1 && tokens[0].value != null ? text : `"${text.replace(/[\\"]/g, '\\$&')}"` }];
  const parts = [[]]; let depth = 0;
  for (const t of tokens) {
    if (t.sign === '(' || t.sign === '{') depth++; if (t.sign === ')' || t.sign === '}') depth--;
    if (!depth && is(t, '||', 'or')) return [{ src: `(${text})` }];
    if (!depth && is(t, '&&', 'and')) parts.push([]); else parts.at(-1).push(t);
  }
  return parts.map(ts => ({ src: text.slice(ts[0].from, ts.at(-1).to).trim(), ...about(ts) }));
}
function about(ts) {
  if (is(ts[0], '!', 'not')) { const inner = about(ts.slice(1)); return inner.values && !inner.not ? { ...inner, not: true } : {}; }
  if (ts[0].sign === '(' && ts.at(-1).sign === ')') return about(ts.slice(1, -1));
  const [f, op, v] = ts, text = t => t?.value ?? t?.word, field = text(f); if (field == null || !isOp(op)) return {};
  const same = is(op, '==', 'eq'), none = is(op, '!=', 'ne');
  if ((same || none) && ts.length === 3 && text(v) != null) return { field, values: [text(v)], not: none };
  if (is(op, 'in') && ts.at(-1).sign === '}') return { field, values: ts.slice(3, -1).map(text).filter(x => x != null), not: false };
  if (is(op, '>=', '>', '<=', '<', 'ge', 'gt', 'le', 'lt') && ts.length === 3) return { field, op: SAME[op.word?.toLowerCase()] || op.sign, number: parseFloat(text(v)) };
  if (same && is(ts[3], '||', 'or')) {                                       // a == 1 || a == 2
    const values = []; for (let i = 0; i < ts.length; i += 4) { if (text(ts[i])?.toLowerCase() !== field.toLowerCase() || !is(ts[i + 1], '==', 'eq') || text(ts[i + 2]) == null || (ts[i + 3] && !is(ts[i + 3], '||', 'or'))) return {}; values.push(text(ts[i + 2])); }
    return { field, values, not: false };
  }
  return {};
}
export const sameField = (a, b) => nameOf(a).toLowerCase() === nameOf(b).toLowerCase();
/** The filter with what it says about one field replaced. values: [] takes that part out. */
export function withValues(text, field, values, not = false) {
  const rest = clauses(text).filter(c => !(c.values && sameField(c.field, field) && c.not === not)).map(c => c.src), f = nameOf(field);
  const is = values.length === 1 ? `${f} == ${quoted(String(values[0]))}` : `${f} in {${values.map(v => quoted(String(v))).join(', ')}}`;
  return [...rest, ...(values.length ? [not ? `!(${is})` : is] : [])].join(' && ');
}
/** The same for `field op number`; number null takes it out. */
export function withLimit(text, field, op, number) { return [...clauses(text).filter(c => !(c.op === op && sameField(c.field, field))).map(c => c.src), ...(number == null ? [] : [`${nameOf(field)} ${op} ${number}`])].join(' && '); }
