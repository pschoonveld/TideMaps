// Tidal current math and data loading. No dependencies.
// Data layout is written by scripts/fetch-noaa.mjs (see that file for the format).

export const Tides = (() => {
  let base = 'data/';
  let meta = null;
  let stations = [];
  const byId = new Map();
  const monthCache = new Map(); // "YYYY-MM/cell" -> Promise<{id: Float64Array events}>

  async function init(dataBase = 'data/') {
    base = dataBase;
    const [m, s] = await Promise.all([
      fetch(base + 'meta.json').then((r) => r.json()),
      fetch(base + 'stations.json').then((r) => r.json()),
    ]);
    meta = m;
    stations = s;
    for (const st of s) byId.set(st.id, st);
    return { meta, stations };
  }

  const monthKey = (t) => new Date(t).toISOString().slice(0, 7);
  const monthStart = (key) => Date.parse(key + '-01T00:00:00Z');

  // Loads one grid cell for one month. Returns a map of station id -> [t(ms), v(kts), t, v, ...]
  function loadCell(key, cell) {
    const k = key + '/' + cell;
    if (monthCache.has(k)) return monthCache.get(k);
    const has = meta.files[key] && meta.files[key].includes(cell);
    const p = !has ? Promise.resolve({}) : fetch(base + k + '.json').then((r) => r.json()).then((obj) => {
      const t0 = monthStart(key);
      const out = {};
      for (const [id, flat] of Object.entries(obj)) {
        const a = new Float64Array(flat.length);
        for (let i = 0; i < flat.length; i += 2) { a[i] = t0 + flat[i] * 60000; a[i + 1] = flat[i + 1] / 100; }
        out[id] = a;
      }
      return out;
    }).catch(() => ({}));
    monthCache.set(k, p);
    return p;
  }

  // Events for one station covering [t0, t1], merged across months.
  async function eventsFor(id, t0, t1) {
    const st = byId.get(id);
    if (!st) return null;
    const keys = new Set([monthKey(t0), monthKey(t1)]);
    const parts = await Promise.all([...keys].map((k) => loadCell(k, st.cell)));
    const merged = [];
    for (const p of parts) if (p[id]) for (let i = 0; i < p[id].length; i += 2) merged.push([p[id][i], p[id][i + 1]]);
    merged.sort((a, b) => a[0] - b[0]);
    return merged.filter((e, i) => i === 0 || e[0] !== merged[i - 1][0]);
  }

  // NOAA's rule for the velocity between two predicted events (slack/max):
  // v = v1 + (v2 - v1) * (cos(pi * (f + 1)) + 1) / 2, f = fraction of the way from t1 to t2.
  function interp(t1, v1, t2, v2, t) {
    const f = (t - t1) / (t2 - t1);
    return v1 + (v2 - v1) * (Math.cos(Math.PI * (f + 1)) + 1) / 2;
  }

  // Velocity at t from a flat Float64Array [t, v, t, v...]. Binary search.
  function velocityAt(a, t) {
    if (!a || a.length < 4 || t < a[0] || t > a[a.length - 2]) return null;
    let lo = 0, hi = a.length / 2 - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (a[mid * 2] <= t) lo = mid; else hi = mid; }
    return interp(a[lo * 2], a[lo * 2 + 1], a[hi * 2], a[hi * 2 + 1], t);
  }

  function velocityFromEvents(ev, t) {
    if (!ev || ev.length < 2) return null;
    for (let i = 0; i < ev.length - 1; i++) {
      if (ev[i][0] <= t && ev[i + 1][0] >= t) return interp(ev[i][0], ev[i][1], ev[i + 1][0], ev[i + 1][1], t);
    }
    return null;
  }

  // Current at a station and time: {v, dir, kind}. dir is the direction the water flows toward.
  async function currentAt(id, t) {
    const st = byId.get(id);
    const data = await loadCell(monthKey(t), st.cell);
    const v = velocityAt(data[id], t);
    return v == null ? null : { v, dir: v >= 0 ? st.flood : st.ebb, kind: kindOf(v) };
  }

  const kindOf = (v) => (Math.abs(v) < 0.1 ? 'slack' : v > 0 ? 'flood' : 'ebb');
  const eventKind = (v, prev, next) => (v === 0 ? 'slack' : v > 0 ? 'max flood' : 'max ebb');

  return {
    init, loadCell, eventsFor, velocityAt, velocityFromEvents, currentAt, monthKey, kindOf, eventKind, interp,
    get meta() { return meta; }, get stations() { return stations; }, station: (id) => byId.get(id),
  };
})();
