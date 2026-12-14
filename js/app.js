import { Tides } from './tides.js';
import { SPONSORS, ROTATE_SECONDS } from './sponsors.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const MIN = 60000, DAY = 86400000;
const STORE = 'tidemaps:v1';

// ---------- state ----------
const saved = (() => { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; } })();
const state = {
  t: Date.now(),
  base: saved.base || 'sat',
  declutter: saved.declutter ?? true,
  selected: null,
  ref: saved.ref || null,
  trip: saved.trip || { depart: null, speed: 6.5, legs: [] },
};
const save = () => {
  try {
    const c = map.getCenter();
    localStorage.setItem(STORE, JSON.stringify({
      base: state.base, declutter: state.declutter, trip: state.trip, ref: state.ref,
      view: [+c.lat.toFixed(4), +c.lng.toFixed(4), map.getZoom()],
    }));
  } catch { /* storage unavailable */ }
};

// ---------- time helpers ----------
const dayStart = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtDay = (t) => new Date(t).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
const fmtDayTime = (t) => new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
const isoDate = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const localInput = (t) => `${isoDate(t)}T${new Date(t).toTimeString().slice(0, 5)}`;
const parseLocal = (s) => { const [d, tm = '00:00'] = s.split('T'); const [y, m, dd] = d.split('-').map(Number); const [h, mi] = tm.split(':').map(Number); return new Date(y, m - 1, dd, h, mi).getTime(); };
const compass = (deg) => deg == null ? '' : ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round(deg / 22.5) % 16];
const tzName = (t) => new Date(t).toLocaleTimeString([], { timeZoneName: 'short' }).split(' ').pop();
const kindLabel = (v) => Math.abs(v) < 0.1 ? 'slack' : v > 0 ? 'flood' : 'ebb';

// ---------- map ----------
const map = L.map('map', { zoomControl: false, worldCopyJump: true, minZoom: 4 });
L.control.zoom({ position: 'bottomright' }).addTo(map);
map.attributionControl.setPrefix('Currents: NOAA CO-OPS predictions');
L.control.scale({ position: 'bottomright', imperial: true, metric: false, maxWidth: 120 }).addTo(map);

const layers = {
  sat: L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19, maxNativeZoom: 18, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
  }),
  labels: L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19, maxNativeZoom: 18, pane: 'overlayPane', opacity: 0.85,
  }),
  chart: L.tileLayer.wms('https://gis.charttools.noaa.gov/arcgis/rest/services/MCS/NOAAChartDisplay/MapServer/exts/MaritimeChartService/WMSServer', {
    layers: '0,1,2,3,4,5,6,7', format: 'image/png', transparent: true, version: '1.3.0', maxZoom: 19,
    attribution: 'Charts: NOAA Office of Coast Survey',
  }),
};
let tileOk = false, tileErr = 0, fallback = null;
for (const l of Object.values(layers)) {
  l.on('tileload', () => { tileOk = true; });
  l.on('tileerror', () => { tileErr++; });
}

function setBase(b) {
  state.base = b;
  for (const l of Object.values(layers)) map.removeLayer(l);
  if (b === 'sat' || b === 'both') { layers.sat.addTo(map); }
  if (b === 'sat') layers.labels.addTo(map);
  if (b === 'chart' || b === 'both') layers.chart.setOpacity(b === 'both' ? 0.7 : 1).addTo(map);
  document.body.classList.toggle('chart-only', b === 'chart');
  map.getContainer().style.background = b === 'chart' ? '#d4eaf2' : '';
  save();
}

// When imagery hosts are blocked (as in some previews), draw a plain coastline so the arrows still have context.
setTimeout(async () => {
  if (tileOk || fallback) return;
  try {
    const geo = await fetch('data/coast.json').then((r) => r.json());
    fallback = L.geoJSON(geo, { style: { color: '#7d6f4f', weight: 1, fillColor: '#e8dcb8', fillOpacity: 1 }, interactive: false }).addTo(map);
    map.getContainer().style.background = '#9cc9d9';
    flash('Map imagery is blocked here, so this shows a plain coastline. Satellite and chart load on the live site.', 6000);
  } catch { /* no fallback available */ }
}, 5000);

// ---------- markers ----------
const markers = new Map(); // id -> L.marker
const visible = new Map(); // id -> {v, dir}
const speedColor = (s) => s < 0.5 ? '#e8f1f2' : s < 1 ? '#ffe066' : s < 2 ? '#ffa94d' : s < 3 ? '#ff6b6b' : '#f03e9a';

function arrowSVG(v, dir, size = 34, fill) {
  const s = Math.abs(v);
  if (s < 0.1 || dir == null) {
    return `<svg viewBox="-17 -17 34 34" width="${size}" height="${size}"><circle r="4.5" fill="#e8f1f2" stroke="#111" stroke-width="1"/></svg>`;
  }
  const k = 0.6 + Math.min(s, 4) / 4 * 0.55;
  return `<svg viewBox="-17 -17 34 34" width="${size}" height="${size}"><g transform="rotate(${dir}) scale(${k})">` +
    `<path d="M0-16 8-3H2.6V15h-5.2V-3H-8Z" fill="${fill || speedColor(s)}" stroke="#111" stroke-width="1.2" stroke-linejoin="round"/></g></svg>`;
}

function markerHTML(id, cur) {
  return arrowSVG(cur.v, cur.dir) + `<span>${Math.abs(cur.v).toFixed(1)}</span>`;
}

function ensureMarker(st) {
  let m = markers.get(st.id);
  if (!m) {
    m = L.marker([st.lat, st.lng], {
      icon: L.divIcon({ className: 'cur-m', iconSize: [34, 34], iconAnchor: [17, 17], html: '' }),
      keyboard: true, title: st.name, riseOnHover: true,
    });
    m.on('click', () => openStation(st.id));
    markers.set(st.id, m);
  }
  return m;
}

function cellsInView() {
  const b = map.getBounds().pad(0.15);
  const out = [];
  const s = Math.floor(b.getSouth() / 2) * 2, n = Math.floor(b.getNorth() / 2) * 2;
  let w = Math.floor(b.getWest() / 2) * 2; const e = Math.floor(b.getEast() / 2) * 2;
  if (e - w > 40) w = e - 40;
  for (let la = s; la <= n; la += 2) for (let lo = w; lo <= e; lo += 2) out.push(`${la}_${lo}`);
  return out;
}

let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  const z = map.getZoom();
  if (z < 7) {
    for (const m of markers.values()) map.removeLayer(m);
    visible.clear();
    flash('Zoom in to see currents', 1500);
    return;
  }
  const key = Tides.monthKey(state.t);
  const cells = cellsInView();
  const loaded = await Promise.all(cells.map((c) => Tides.loadCell(key, c)));
  if (seq !== renderSeq) return;
  const b = map.getBounds().pad(0.05);
  const cand = [];
  for (const data of loaded) {
    for (const [id, arr] of Object.entries(data)) {
      const st = Tides.station(id);
      if (!st || !b.contains([st.lat, st.lng])) continue;
      const v = Tides.velocityAt(arr, state.t);
      if (v == null) continue;
      cand.push({ st, v, dir: v >= 0 ? st.flood : st.ebb });
    }
  }
  // Declutter: stations with the strongest predicted current over the whole year win, so the same
  // arrows stay on screen as the time changes; skip any station within 46px of one already shown.
  let keep = cand;
  if (state.declutter) {
    const R2 = 46 * 46;
    keep = [];
    const pts = [];
    const sorted = cand.map((c) => ({ c, p: map.latLngToContainerPoint([c.st.lat, c.st.lng]) }))
      .sort((a, b) => (b.c.st.id === state.selected) - (a.c.st.id === state.selected) || (b.c.st.peak ?? 0) - (a.c.st.peak ?? 0) || (a.c.st.id < b.c.st.id ? -1 : 1));
    for (const { c, p } of sorted) {
      if (pts.some((q) => (q.x - p.x) ** 2 + (q.y - p.y) ** 2 < R2)) continue;
      pts.push(p); keep.push(c);
    }
  }
  const ids = new Set(keep.map((c) => c.st.id));
  for (const [id, m] of markers) if (!ids.has(id) && map.hasLayer(m)) map.removeLayer(m);
  visible.clear();
  for (const c of keep) {
    const m = ensureMarker(c.st);
    if (!map.hasLayer(m)) m.addTo(map);
    const el = m.getElement();
    if (el) {
      el.innerHTML = markerHTML(c.st.id, c);
      el.classList.toggle('sel', c.st.id === state.selected);
      el.setAttribute('aria-label', `${c.st.name}: ${Math.abs(c.v).toFixed(1)} knots ${kindLabel(c.v)}`);
    }
    visible.set(c.st.id, c);
  }
  drawStrip();
  if (!cand.length && cells.length) flash('No current stations in this area');
}

// ---------- status toast ----------
let flashTimer;
function flash(msg, ms = 2500) {
  const el = $('#status');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => el.classList.remove('on'), ms);
}

// ---------- date and time dock ----------
const dateInput = $('#date'), timeInput = $('#time');
// The slider runs from 2 h before midnight to 2 h after the next one, so dragging past either end
// carries on into the neighbouring day; on release it re-centres on whichever day you landed in.
const PAD = 120;
timeInput.min = -PAD; timeInput.max = 1440 - 10 + PAD;
let sliderDay = null, dragging = false;
for (const sp of document.querySelectorAll('.ticks span')) {
  const i = [...sp.parentNode.children].indexOf(sp);
  sp.style.left = ((i * 180 + PAD) / (1440 + 2 * PAD) * 100) + '%';
}
function syncDock() {
  const ds = dayStart(state.t);
  const today = dayStart(Date.now());
  const diff = Math.round((ds - today) / DAY);
  const rel = diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : diff === -1 ? 'Yesterday' : '';
  $('#dateLabel').innerHTML = (rel ? `<span class="rel">${rel}, </span>` : '') + fmtDay(ds);
  dateInput.value = isoDate(ds);
  if (!dragging || sliderDay == null) {
    if (sliderDay !== ds) { sliderDay = ds; drawStrip(); }
    timeInput.value = Math.round((state.t - ds) / MIN);
  }
  $('#timeLabel').textContent = fmtTime(state.t);
}
function setTime(t, { pan } = {}) {
  const { start, end } = Tides.meta || {};
  if (start) {
    const lo = parseLocal(start), hi = parseLocal(end) + DAY - MIN;
    if (t < lo || t > hi) { flash(`Predictions run ${fmtDay(lo)} to ${fmtDay(hi)}`); t = Math.min(Math.max(t, lo), hi); }
  }
  state.t = t;
  syncDock();
  render();
  if (state.selected) renderStation(state.selected, false);
  if (!$('#trip').hidden) renderTrip();
}
dateInput.addEventListener('change', () => {
  if (!dateInput.value) return;
  setTime(parseLocal(dateInput.value) + (state.t - dayStart(state.t)));
});
timeInput.addEventListener('input', () => { dragging = true; setTime(sliderDay + timeInput.value * MIN); });
timeInput.addEventListener('change', () => { dragging = false; syncDock(); });
timeInput.addEventListener('pointerup', () => { if (dragging) { dragging = false; syncDock(); } });
$('#dayPrev').addEventListener('click', () => setTime(state.t - DAY));
$('#dayNext').addEventListener('click', () => setTime(state.t + DAY));
$('[data-jump=now]').addEventListener('click', () => setTime(Math.round(Date.now() / (10 * MIN)) * 10 * MIN));

let playTimer = null;
$('#play').addEventListener('click', () => {
  if (playTimer) { clearInterval(playTimer); playTimer = null; $('#playIcon').setAttribute('d', 'M8 5v14l11-7z'); return; }
  $('#playIcon').setAttribute('d', 'M7 5h4v14H7zM13 5h4v14h-4z');
  playTimer = setInterval(() => setTime(state.t + 10 * MIN), 400);
});

// Strip under the time slider: the day's current curve at one reference station, so slack and
// max times are visible while scrubbing. The reference only changes when you open a station
// (or, before you have opened any, it is the station nearest the map centre), so it stays put
// while the time moves.
let stripKey = '';
function pickRef() {
  if (state.ref && Tides.station(state.ref)) return state.ref;
  const c = map.getCenter();
  let best = null, bd = Infinity;
  for (const id of visible.keys()) {
    const st = Tides.station(id);
    const d = (st.lat - c.lat) ** 2 + ((st.lng - c.lng) * Math.cos(c.lat * Math.PI / 180)) ** 2;
    if (d < bd) { bd = d; best = id; }
  }
  if (best) { state.ref = best; save(); }
  return best;
}
async function drawStrip() {
  const el = $('#tideStrip');
  const id = pickRef();
  const d0 = sliderDay ?? dayStart(state.t);
  const key = id + ':' + d0;
  if (!id || key === stripKey) return;
  stripKey = key;
  const ev = await Tides.eventsFor(id, d0 - DAY / 4, d0 + DAY * 1.25);
  if (stripKey !== key) return;
  const W = (1440 + 2 * PAD) / 5, H = 26, mid = H / 2, x0 = PAD / 5, x1 = (PAD + 1440) / 5;
  let max = 0.5;
  const pts = [];
  for (let i = 0; i <= W; i++) { const v = Tides.velocityFromEvents(ev, d0 + (i * 5 - PAD) * MIN) ?? 0; pts.push(v); max = Math.max(max, Math.abs(v)); }
  const y = (v) => mid - (v / max) * (mid - 2);
  const area = (sign) => `M0 ${mid} ` + pts.map((v, i) => `L${i} ${y(sign * v > 0 ? v : 0).toFixed(1)}`).join(' ') + ` L${W} ${mid}Z`;
  const st = Tides.station(id);
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">` +
    `<path d="${area(1)}" fill="var(--flood)" opacity=".55"/><path d="${area(-1)}" fill="var(--ebb)" opacity=".55"/>` +
    `<line x1="0" x2="${W}" y1="${mid}" y2="${mid}" stroke="currentColor" opacity=".25" stroke-width=".5"/>` +
    `<rect x="0" y="0" width="${x0}" height="${H}" fill="currentColor" opacity=".12"/><rect x="${x1}" y="0" width="${W - x1}" height="${H}" fill="currentColor" opacity=".12"/></svg>`;
  $('#refName').textContent = st.name;
  $('#refName').title = `Current curve at ${st.name}: flood above the line, ebb below. `;
  $('#refName').dataset.id = id;
}

// ---------- station sheet ----------
async function openStation(id, { fly } = {}) {
  state.selected = id;
  state.ref = id;
  $('#trip').hidden = true;
  $('#sheet').hidden = false;
  const st = Tides.station(id);
  await renderStation(id, true);
  if (fly) map.setView([st.lat, st.lng], Math.max(map.getZoom(), 12), { animate: false });
  keepVisible(st);
  render();
}

async function renderStation(id, full) {
  const st = Tides.station(id);
  const d0 = dayStart(state.t);
  const ev = await Tides.eventsFor(id, d0 - DAY / 4, d0 + DAY * 1.25);
  const v = Tides.velocityFromEvents(ev, state.t);
  const dir = v == null ? null : v >= 0 ? st.flood : st.ebb;
  const k = v == null ? 'slack' : kindLabel(v);
  const today = ev.filter((e) => e[0] >= d0 && e[0] < d0 + DAY);
  const inTrip = state.trip.legs.some((l) => l.id === id);

  // 24h curve
  const W = 360, H = 84, top = 8, bot = 68, mid = (top + bot) / 2;
  let max = 0.5; const pts = [];
  for (let i = 0; i <= 144; i++) { const vv = Tides.velocityFromEvents(ev, d0 + i * 10 * MIN) ?? 0; pts.push(vv); max = Math.max(max, Math.abs(vv)); }
  max = Math.ceil(max);
  const x = (t) => ((t - d0) / DAY) * W, y = (vv) => mid - (vv / max) * (mid - top);
  const line = pts.map((vv, i) => `${i ? 'L' : 'M'}${(i / 144 * W).toFixed(1)} ${y(vv).toFixed(1)}`).join(' ');
  const ticks = [0, 6, 12, 18].map((h) => `<text x="${(h / 24) * W + 2}" y="${H - 4}">${h === 0 ? '12a' : h === 12 ? '12p' : h > 12 ? h - 12 + 'p' : h + 'a'}</text>`).join('');
  const dots = today.map((e) => `<circle cx="${x(e[0]).toFixed(1)}" cy="${y(e[1]).toFixed(1)}" r="3.5" fill="${e[1] === 0 ? 'var(--muted)' : e[1] > 0 ? 'var(--flood)' : 'var(--ebb)'}"/>`).join('');
  const nowX = x(state.t).toFixed(1);
  const curve = `<svg class="curve" viewBox="0 0 ${W} ${H}" role="img" aria-label="Current through the day">` +
    `<line x1="0" x2="${W}" y1="${mid}" y2="${mid}" stroke="currentColor" opacity=".3"/>` +
    `<text x="${W - 2}" y="${top + 8}" text-anchor="end">flood ${max} kt</text><text x="${W - 2}" y="${bot}" text-anchor="end">ebb ${max} kt</text>` +
    `<path d="${line}" fill="none" stroke="currentColor" stroke-width="2"/>${dots}` +
    `<line x1="${nowX}" x2="${nowX}" y1="${top - 6}" y2="${bot + 4}" stroke="var(--magenta)" stroke-width="2.5"/>${ticks}</svg>`;

  const cells = today.map((e) => {
    const cls = e[1] === 0 ? 'slack' : e[1] > 0 ? 'flood' : 'ebb';
    const what = e[1] === 0 ? 'Slack' : `${e[1] > 0 ? 'Flood' : 'Ebb'} ${Math.abs(e[1]).toFixed(1)} ${compass(e[1] > 0 ? st.flood : st.ebb)}`;
    return `<li class="${e[0] < state.t ? 'past' : ''}"><b>${fmtTime(e[0]).replace(/\s?([AP])M/, (_, p) => p.toLowerCase())}</b><span class="${cls}">${what}</span></li>`;
  }).join('');
  const nowLine = v == null ? '<span>No prediction for this time</span>' :
    `${arrowSVG(v, dir, 26, v > 0 ? 'var(--flood)' : v < 0 ? 'var(--ebb)' : null)}<b class="${k}">${Math.abs(v).toFixed(1)} kt ${k}${k !== 'slack' ? ' ' + compass(dir) : ''}</b>`;

  $('#sheetBody').innerHTML =
    `<h2 title="${esc(st.name)}">${esc(st.name)}</h2>` +
    `<div class="now">${nowLine}<span class="meta">${esc(st.id)}${st.depth ? ` · ${esc(st.depth)} ft` : ''} · fl ${st.flood ?? '–'}° eb ${st.ebb ?? '–'}°</span></div>` +
    curve +
    `<p class="evh">${fmtDay(d0)} · times ${tzName(d0)}</p><ul class="ev">${cells}</ul>` +
    `<div class="row">${FEATURE_TRIP ? `<button class="primary" id="tripToggle">${inTrip ? '− Plan' : '+ Plan'}</button>` : ''}` +
    `<a href="https://tidesandcurrents.noaa.gov/noaacurrents/predictions?id=${encodeURIComponent(st.id)}_${encodeURIComponent(st.bin)}" target="_blank" rel="noopener">NOAA</a>` +
    `<button id="copyLink">Copy link</button></div>`;

  $('#tripToggle')?.addEventListener('click', () => { toggleTrip(id); renderStation(id); });
  $('#copyLink').addEventListener('click', async () => {
    const u = new URL(location.href.split('?')[0].split('#')[0]);
    u.searchParams.set('s', id);
    u.searchParams.set('t', localInput(state.t));
    try { await navigator.clipboard.writeText(u.toString()); flash('Link copied'); } catch { flash(u.toString(), 6000); }
  });
}

// On phones the card covers the lower map: nudge the map so the station sits in the open part.
function keepVisible(st) {
  if (window.innerWidth >= 760) return;
  const p = map.latLngToContainerPoint([st.lat, st.lng]);
  const top = 70, bottom = $('#sheet').getBoundingClientRect().top - 20;
  if (p.y > top && p.y < bottom) return;
  map.panBy([0, p.y - (top + bottom) / 2], { animate: true });
}

function closeSheets() {
  $('#sheet').hidden = true;
  $('#trip').hidden = true;
  $('#tripBtn').setAttribute('aria-expanded', 'false');
  state.selected = null;
  render();
}
for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', closeSheets);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheets(); });

// ---------- passage plan ----------
// Passage plan is switched off for now; set to true to bring back the + Plan button and trip sheet.
const FEATURE_TRIP = false;
if (!FEATURE_TRIP) $('#tripBtn').hidden = true;
const tripLine = L.polyline([], { color: '#c2187a', weight: 3, dashArray: '6 6', interactive: false }).addTo(map);
function nmBetween(a, b) { return map.distance([a.lat, a.lng], [b.lat, b.lng]) / 1852; }

function toggleTrip(id) {
  const legs = state.trip.legs;
  const i = legs.findIndex((l) => l.id === id);
  if (i >= 0) legs.splice(i, 1);
  else {
    const prev = legs.length ? Tides.station(legs[legs.length - 1].id) : null;
    legs.push({ id, nm: prev ? Math.round(nmBetween(prev, Tides.station(id)) * 10) / 10 : 0 });
    if (!state.trip.depart) state.trip.depart = state.t;
    flash(`Added to passage plan (${legs.length})`);
  }
  updateTripUI();
}

function updateTripUI() {
  const legs = state.trip.legs;
  $('#tripCount').textContent = legs.length || '';
  if (FEATURE_TRIP) tripLine.setLatLngs(legs.map((l) => Tides.station(l.id)).filter(Boolean).map((s) => [s.lat, s.lng]));
  save();
}

async function renderTrip() {
  const { legs, speed } = state.trip;
  const depart = state.trip.depart ?? state.t;
  $('#tripDepart').value = localInput(depart);
  $('#tripSpeed').value = speed;
  if (!legs.length) { $('#legs').innerHTML = '<li class="hint">No stations yet. Tap an arrow on the map, then Add to passage plan.</li>'; return; }
  let cum = 0;
  const items = await Promise.all(legs.map(async (l) => {
    cum += Number(l.nm) || 0;
    const eta = depart + (cum / Math.max(speed, 0.1)) * 3600000;
    const st = Tides.station(l.id);
    const ev = await Tides.eventsFor(l.id, eta - DAY / 2, eta + DAY);
    const v = Tides.velocityFromEvents(ev, eta);
    const nextSlack = ev.find((e) => e[0] > eta && e[1] === 0);
    const nextMax = ev.find((e) => e[0] > eta && e[1] !== 0);
    return { l, st, eta, v, nextSlack, nextMax };
  }));
  $('#legs').innerHTML = items.map(({ l, st, eta, v, nextSlack, nextMax }, i) => {
    const k = v == null ? '' : kindLabel(v);
    const cur = v == null ? 'No prediction' :
      `<b class="${k}">${k === 'slack' ? 'Slack' : `${Math.abs(v).toFixed(1)} kt ${k} toward ${compass(v > 0 ? st.flood : st.ebb)}`}</b>` +
      (nextSlack ? ` · slack ${fmtTime(nextSlack[0])}` : '') +
      (nextMax ? ` · max ${nextMax[1] > 0 ? 'flood' : 'ebb'} ${Math.abs(nextMax[1]).toFixed(1)} at ${fmtTime(nextMax[0])}` : '');
    return `<li class="leg"><span class="nm">${esc(st.name)}</span><span class="eta">${fmtDayTime(eta)}</span>` +
      `<span class="cur">${cur}</span>` +
      `<span class="ctrl"><label>${i ? 'Leg' : 'From start'} <input type="number" min="0" step="0.5" inputmode="decimal" value="${l.nm}" data-i="${i}" aria-label="Leg distance in nautical miles"> nm</label>` +
      `<button data-show="${i}" data-eta="${eta}">Show</button><button data-up="${i}" aria-label="Move up">↑</button><button data-del="${i}" aria-label="Remove">✕</button></span></li>`;
  }).join('');
}

$('#legs').addEventListener('change', (e) => {
  const i = e.target.dataset.i;
  if (i != null) { state.trip.legs[i].nm = Math.max(0, Number(e.target.value) || 0); save(); renderTrip(); }
});
$('#legs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const legs = state.trip.legs;
  if (b.dataset.show != null) {
    const st = Tides.station(legs[b.dataset.show].id);
    map.flyTo([st.lat, st.lng], Math.max(map.getZoom(), 11), { duration: 0.8 });
    setTime(Math.round(Number(b.dataset.eta) / (10 * MIN)) * 10 * MIN);
  } else if (b.dataset.up != null) {
    const i = +b.dataset.up; if (i > 0) [legs[i - 1], legs[i]] = [legs[i], legs[i - 1]];
    updateTripUI(); renderTrip();
  } else if (b.dataset.del != null) {
    legs.splice(+b.dataset.del, 1); updateTripUI(); renderTrip();
  }
});
$('#tripDepart').addEventListener('change', (e) => { if (e.target.value) { state.trip.depart = parseLocal(e.target.value); save(); renderTrip(); } });
$('#tripSpeed').addEventListener('change', (e) => { state.trip.speed = Math.max(0.5, Number(e.target.value) || 6.5); save(); renderTrip(); });
for (const b of document.querySelectorAll('[data-shift]')) b.addEventListener('click', () => {
  state.trip.depart = (state.trip.depart ?? state.t) + b.dataset.shift * MIN; save(); renderTrip();
});
$('#tripClear').addEventListener('click', () => { state.trip.legs = []; state.trip.depart = null; updateTripUI(); renderTrip(); });
$('#tripBtn').addEventListener('click', () => {
  const open = $('#trip').hidden;
  $('#sheet').hidden = true; state.selected = null;
  $('#trip').hidden = !open;
  $('#tripBtn').setAttribute('aria-expanded', String(open));
  if (open) {
    renderTrip();
    const pts = tripLine.getLatLngs();
    if (pts.length > 1) map.fitBounds(L.latLngBounds(pts).pad(0.2));
  }
  render();
});

// ---------- layers popover ----------
$('#layersBtn').addEventListener('click', () => {
  const p = $('#layers'); p.hidden = !p.hidden;
  $('#layersBtn').setAttribute('aria-expanded', String(!p.hidden));
});
for (const r of document.querySelectorAll('input[name=base]')) r.addEventListener('change', () => setBase(r.value));
$('#declutter').addEventListener('change', (e) => { state.declutter = e.target.checked; save(); render(); });
map.on('click', () => { $('#layers').hidden = true; $('#results').hidden = true; });

// ---------- search ----------
const q = $('#q'), results = $('#results');
q.addEventListener('input', () => {
  const s = q.value.trim().toLowerCase();
  if (s.length < 2) { results.hidden = true; return; }
  const hits = Tides.stations.filter((st) => st.name.toLowerCase().includes(s) || st.id.toLowerCase() === s).slice(0, 10);
  results.innerHTML = hits.length ? hits.map((st) => `<li><button data-id="${esc(st.id)}">${esc(st.name)}<small>${esc(st.id)} · ${st.lat.toFixed(2)}, ${st.lng.toFixed(2)}</small></button></li>`).join('')
    : '<li><button disabled>No stations match</button></li>';
  results.hidden = false;
});
results.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-id]'); if (!b) return;
  results.hidden = true; q.value = ''; q.blur();
  openStation(b.dataset.id, { fly: true });
});

// ---------- locate ----------
$('#locate').addEventListener('click', () => {
  if (!navigator.geolocation) return flash('Location is not available');
  navigator.geolocation.getCurrentPosition(
    (p) => map.flyTo([p.coords.latitude, p.coords.longitude], 12),
    () => flash('Location is not available here'),
    { enableHighAccuracy: false, timeout: 8000 },
  );
});

// ---------- sponsors ----------
{
  const a = $('#sponsorLink');
  let i = Math.floor(Math.random() * SPONSORS.length);
  const show = () => {
    const sp = SPONSORS[i % SPONSORS.length];
    a.textContent = '';
    if (sp.logo) { const img = new Image(); img.src = sp.logo; img.alt = sp.name; a.append(img); } else a.textContent = sp.name;
    if (sp.url) a.href = sp.url; else a.removeAttribute('href');
    a.classList.remove('out');
  };
  if (SPONSORS.length) {
    show();
    if (SPONSORS.length > 1) setInterval(() => { a.classList.add('out'); setTimeout(() => { i++; show(); }, 400); }, ROTATE_SECONDS * 1000);
  } else $('#sponsor').hidden = true;
}

// keep sheets sitting above the date/time dock
const dockRO = new ResizeObserver(() => document.documentElement.style.setProperty('--dock-h', $('#dock').offsetHeight + 'px'));
dockRO.observe($('#dock'));

// ---------- boot ----------
(async () => {
  const params = new URLSearchParams(location.search);
  const v = saved.view || [41.25, -72.3, 9];
  map.setView([v[0], v[1]], v[2]);
  if (params.get('ll')) { const [la, lo] = params.get('ll').split(',').map(Number); map.setView([la, lo], Number(params.get('z')) || 11); }
  for (const r of document.querySelectorAll('input[name=base]')) r.checked = r.value === state.base;
  $('#declutter').checked = state.declutter;
  setBase(state.base);
  flash('Loading stations…', 10000);
  try {
    await Tides.init('data/');
  } catch (e) {
    flash('Could not load current data', 10000);
    throw e;
  }
  const { start, end } = Tides.meta;
  dateInput.min = start; dateInput.max = end;
  flash(`${Tides.stations.length.toLocaleString()} stations loaded`, 1500);
  let t = Math.round(Date.now() / (10 * MIN)) * 10 * MIN;
  if (params.get('t')) t = parseLocal(params.get('t'));
  updateTripUI();
  setTime(t);
  map.on('moveend', () => { render(); save(); });
  if (params.get('s') && Tides.station(params.get('s'))) openStation(params.get('s'), { fly: !params.get('ll') });
})();
