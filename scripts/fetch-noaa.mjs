#!/usr/bin/env node
// Pulls NOAA CO-OPS tidal current predictions (max flood / slack / max ebb events)
// for every current prediction station and writes compact JSON files the site loads.
//
// Usage:
//   node scripts/fetch-noaa.mjs                       # this month through the same month next year
//   node scripts/fetch-noaa.mjs --start 2027-01-01 --end 2027-12-31
//   node scripts/fetch-noaa.mjs --bbox 40,-75,45,-66   # only stations inside lat/lng box (S,W,N,E)
//   node scripts/fetch-noaa.mjs --concurrency 6 --out data
//
// Output:
//   data/stations.json          station list: id, name, lat, lng, bin, depth, flood/ebb direction, grid cell
//   data/YYYY-MM/<cell>.json    { stationId: [t0, v0, t1, v1, ...] } for every station in that grid cell
//                               t = minutes since the start of the month (UTC), v = knots x 100
//                               (+ flood, - ebb, 0 slack). Each month also carries the last event of the
//                               previous month and the first of the next, so the site can interpolate at the edges.
//   data/meta.json              date range, generation time, file list
//
// The site interpolates between events with NOAA's cosine rule, the same method as the original tidemaps.

import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

// Behind a proxy? Node 22+ honours HTTPS_PROXY when run with NODE_USE_ENV_PROXY=1.

const API = 'https://api.tidesandcurrents.noaa.gov/api/prod/datagetter';
const MDAPI = 'https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=currentpredictions&units=english';
const CELL = 2; // grid cell size in degrees

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => {
  if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
  return acc;
}, []));

const now = new Date();
const start = args.start || `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
// default: 13 months, from the 1st of this month to the end of the same month next year
const end = args.end || new Date(Date.UTC(now.getUTCFullYear() + 1, now.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
const outDir = args.out || 'data';
const concurrency = Number(args.concurrency || 6);
const bbox = args.bbox ? args.bbox.split(',').map(Number) : null;
const cacheDir = path.join(outDir, '.cache');

const ymd = (s) => s.replaceAll('-', '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cellOf = (lat, lng) => `${Math.floor(lat / CELL) * CELL}_${Math.floor(lng / CELL) * CELL}`;

// NOAA starts answering 403 when a client asks too fast (it does this to GitHub's runners), so
// every worker shares one pace: requests are spaced out, and a 403/429 pauses everyone before retrying.
let nextSlot = 0, cooldownUntil = 0;
const SPACING = Number(args.spacing || 150);
async function waitTurn() {
  for (;;) {
    const now = Date.now();
    const at = Math.max(nextSlot, cooldownUntil);
    if (at <= now) { nextSlot = now + SPACING; return; }
    await sleep(at - now);
  }
}
async function getJSON(url, tries = 7) {
  let last;
  for (let i = 0; i < tries; i++) {
    await waitTurn();
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'tidemaps-data-builder' } });
      if (r.ok) return await r.json();
      last = new Error(`HTTP ${r.status}`);
      if (r.status === 403 || r.status === 429) {
        cooldownUntil = Math.max(cooldownUntil, Date.now() + 15000 * 2 ** Math.min(i, 3));
        continue;
      }
      if (r.status < 500) throw last;
    } catch (e) {
      last = e;
      if (/^HTTP 4/.test(e.message)) throw e;
    }
    await sleep(1000 * 2 ** i);
  }
  throw last;
}

// One entry per station: NOAA lists a station once per depth bin; keep the shallowest,
// which is closest to what a boat feels.
async function loadStations() {
  const { stations } = await getJSON(MDAPI);
  const byId = new Map();
  for (const s of stations) {
    if (s.type === 'W') continue; // "weak and variable": NOAA publishes no predictions
    if (bbox && !(s.lat >= bbox[0] && s.lng >= bbox[1] && s.lat <= bbox[2] && s.lng <= bbox[3])) continue;
    const prev = byId.get(s.id);
    const depth = s.depth ?? Infinity;
    if (!prev || depth < (prev.depth ?? Infinity)) byId.set(s.id, s);
  }
  return [...byId.values()].map((s) => ({
    id: s.id, name: s.name, lat: +s.lat, lng: +s.lng, bin: s.currbin,
    depth: s.depth, type: s.type, cell: cellOf(+s.lat, +s.lng),
  }));
}

// NOAA caps one request at a year (31 days for some intervals), so ask in 6-month chunks.
function chunks(startStr, endStr) {
  const out = [];
  let a = new Date(startStr + 'T00:00:00Z');
  const z = new Date(endStr + 'T00:00:00Z');
  while (a <= z) {
    const b = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + 6, 0));
    const e = b < z ? b : z;
    out.push([a.toISOString().slice(0, 10), e.toISOString().slice(0, 10)]);
    a = new Date(e.getTime() + 86400000);
  }
  return out;
}

async function fetchStation(st) {
  const cacheFile = path.join(cacheDir, `${st.id}_${ymd(start)}_${ymd(end)}.json`);
  if (existsSync(cacheFile)) return JSON.parse(await readFile(cacheFile, 'utf8'));
  // pad a day on each side so every month has a neighbour event to interpolate from
  const s = new Date(new Date(start + 'T00:00:00Z').getTime() - 86400000).toISOString().slice(0, 10);
  const e = new Date(new Date(end + 'T00:00:00Z').getTime() + 86400000).toISOString().slice(0, 10);
  const events = [];
  let flood = null, ebb = null;
  for (const [a, b] of chunks(s, e)) {
    const url = `${API}?station=${encodeURIComponent(st.id)}&bin=${st.bin}&product=currents_predictions` +
      `&begin_date=${ymd(a)}&end_date=${ymd(b)}&interval=MAX_SLACK&units=english&time_zone=gmt&format=json&application=tidemaps`;
    const d = await getJSON(url);
    if (d.error) throw new Error(d.error.message);
    for (const p of d.current_predictions.cp) {
      flood ??= p.meanFloodDir; ebb ??= p.meanEbbDir;
      events.push([Date.parse(p.Time.replace(' ', 'T') + ':00Z'), Math.round(p.Velocity_Major * 100)]);
    }
  }
  const res = { flood, ebb, events };
  await writeFile(cacheFile, JSON.stringify(res));
  return res;
}

async function pool(items, n, fn) {
  let i = 0, done = 0;
  const failed = [];
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) {
      const it = items[i++];
      try { it.result = await fn(it); } catch (e) { failed.push([it.id, e.message]); }
      if (++done % 50 === 0 || done === items.length) console.log(`  ${done}/${items.length} stations`);
    }
  }));
  return failed;
}

async function main() {
  await mkdir(cacheDir, { recursive: true });
  console.log(`Station list from NOAA…`);
  const stations = await loadStations();
  console.log(`${stations.length} stations. Predictions ${start} to ${end}…`);
  const failed = await pool(stations, concurrency, fetchStation);
  if (failed.length) console.log(`${failed.length} stations had no predictions (skipped):`, failed.slice(0, 10));
  // A handful of NOAA stations never return predictions; many more than that means NOAA was
  // refusing us. Stop before writing, so the deploy keeps the data already on the site.
  const maxFailed = Number(args['max-failed'] ?? 40);
  if (failed.length > maxFailed) {
    console.error(`Too many stations failed (${failed.length} > ${maxFailed}); not writing data.`);
    process.exit(1);
  }

  const ok = stations.filter((s) => s.result && s.result.events.length);
  // months in range
  const months = [];
  for (let d = new Date(start.slice(0, 7) + '-01T00:00:00Z'); d <= new Date(end + 'T00:00:00Z');
    d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) months.push(d);

  const files = {};
  for (const m of months) {
    const key = m.toISOString().slice(0, 7);
    const t0 = m.getTime();
    const t1 = Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1);
    const cells = {};
    for (const s of ok) {
      const ev = s.result.events;
      let a = ev.findIndex((e) => e[0] >= t0); if (a === -1) continue; if (a > 0) a--;
      let b = ev.findIndex((e) => e[0] >= t1); if (b === -1) b = ev.length - 1;
      const flat = [];
      for (let k = a; k <= b; k++) flat.push(Math.round((ev[k][0] - t0) / 60000), ev[k][1]);
      (cells[s.cell] ??= {})[s.id] = flat;
    }
    await mkdir(path.join(outDir, key), { recursive: true });
    for (const [cell, obj] of Object.entries(cells)) {
      await writeFile(path.join(outDir, key, `${cell}.json`), JSON.stringify(obj));
    }
    files[key] = Object.keys(cells).sort();
  }

  const list = ok.map((s) => ({
    id: s.id, name: s.name, lat: s.lat, lng: s.lng, bin: s.bin, depth: s.depth,
    flood: s.result.flood, ebb: s.result.ebb, cell: s.cell,
    // strongest flood or ebb in the whole range (knots): the site uses it to pick which arrow to keep when they overlap
    peak: Math.max(...s.result.events.map((e) => Math.abs(e[1]))) / 100,
  }));
  await writeFile(path.join(outDir, 'stations.json'), JSON.stringify(list));
  await writeFile(path.join(outDir, 'meta.json'), JSON.stringify({
    start, end, cellSize: CELL, generated: new Date().toISOString(), source: 'NOAA CO-OPS currents_predictions MAX_SLACK', files,
  }));
  console.log(`Wrote ${list.length} stations, ${months.length} months to ${outDir}/`);
}

main().catch((e) => { console.error(e); process.exit(1); });
