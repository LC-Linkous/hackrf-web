// labels.js — what you add to the packets: filters under a name, colours, and names for addresses.
// All of it stays in this browser.
// SPDX-License-Identifier: GPL-2.0-only
import { compileFilter } from './packetfilter.js';

export const COLORS = { '': 'No colour', red: 'Red', orange: 'Orange', green: 'Green', blue: 'Blue', purple: 'Purple' };
const FILTERS = 'hackrf-web.filters', NAMES = 'hackrf-web.names', MOST = 50, MOST_NAMES = 2000, LONG = 40;
const load = key => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
const store = (key, v) => { try { localStorage.setItem(key, JSON.stringify(v)); return true; } catch { return false; } };

/** Filters with a name. One with a colour also marks what fits, wherever it is; the first that fits counts. */
export function createFilters() {
  const good = f => f && typeof f.name === 'string' && f.name.trim() && f.name.length <= 60 && typeof f.filter === 'string' && f.filter.trim() && !compileFilter(f.filter).error;
  const clean = l => (Array.isArray(l) ? l : []).filter(good).map(f => ({ name: f.name.trim(), filter: f.filter.trim(), color: Object.hasOwn(COLORS, f.color) ? f.color : '', test: compileFilter(f.filter).test })).slice(0, MOST);
  let list = clean(load(FILTERS));
  const plain = () => list.map(({ test, ...f }) => f), save = () => store(FILTERS, plain());
  const api = {
    get list() { return list; }, plain,
    /** Adds one, or changes the one with that name. → '' or what is wrong. */
    put(name, filter, color = '') {
      const [f] = clean([{ name, filter, color }]); if (!f) return !name.trim() ? 'Give it a name.' : !filter.trim() ? 'Type or tick a filter first.' : 'That filter is not finished.';
      const i = list.findIndex(x => x.name === f.name); if (i >= 0) list[i] = f; else if (list.length >= MOST) return `There is room for ${MOST}. Delete one first.`; else list.push(f);
      return save() ? '' : 'This browser did not keep it: its storage is full or switched off.';
    },
    drop(name) { list = list.filter(f => f.name !== name); save(); },
    up(name) { const i = list.findIndex(f => f.name === name); if (i > 0) { [list[i - 1], list[i]] = [list[i], list[i - 1]]; save(); } },
    /** From a setup: those with a name that is here already are replaced, the others stay. */
    merge(more) { for (const f of clean(more)) { const i = list.findIndex(x => x.name === f.name); if (i >= 0) list[i] = f; else if (list.length < MOST) list.push(f); } save(); },
    rule: p => list.find(f => f.color && f.test(p)),
  };
  return api;
}

/** Names for addresses, one for each protocol and address. */
export function createNames() {
  const map = new Map((Array.isArray(load(NAMES)) ? load(NAMES) : []).filter(x => Array.isArray(x) && x.length === 3 && x.every(s => typeof s === 'string') && x[2]).slice(0, MOST_NAMES).map(([k, w, n]) => [`${k} ${w}`, [k, w, n.slice(0, LONG)]]));
  return {
    get: (kind, who) => map.get(`${kind} ${who}`)?.[2],
    /** An empty name takes it away. → was there room? */
    set(kind, who, name) { name = name.trim().slice(0, LONG); const key = `${kind} ${who}`; if (!name) map.delete(key); else if (map.size >= MOST_NAMES && !map.has(key)) return false; else map.set(key, [kind, who, name]); return store(NAMES, [...map.values()]); },
    all: () => [...map.values()].sort((a, b) => a[2].localeCompare(b[2])),
    /** For a list of addresses that does not say of which protocol. */
    of(who) { for (const [, w, n] of map.values()) if (w === who) return n; },
  };
}
