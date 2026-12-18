{
// ---------------------------------------------------------------------------
// Paseo: ranked Boston events with a walking map.
// Data: data/events.json and data/routes.json, written by scraper/scrape.py.
// ---------------------------------------------------------------------------
const TZ = 'America/New_York';
const ROUTER = 'https://routing.openstreetmap.de/routed-foot/route/v1/driving';
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const WHEN = [['today', 'Today'], ['tomorrow', 'Tomorrow'], ['weekend', 'This weekend'], ['week', 'This week'], ['next7', 'Next 7 days']];
const WALKS = [['any', 'Any distance'], ['20', 'Up to 20 min'], ['30', 'Up to 30 min'], ['45', 'Up to 45 min'], ['60', 'Up to 1 hr'], ['90', 'Up to 1.5 hr']];
const SORTS = [['best', 'Best for us'], ['soon', 'Soonest'], ['near', 'Closest']];

// What we like. Each interest scores an event by its strongest signal: a calendar
// category (weights below) or a keyword in the title. Food, music and community
// lead; the rest nudge. "min" is the score needed to show the tag / match the chip.
const INTERESTS = [
  { id: 'food', label: 'Food & drink', min: 2, cats: { Food: 4, Drinks: 2 }, kwW: 4,
    kw: /\b(food|foodie|tasting|tastings|brunch|dinner|lunch|chef|cooking|bakery|baking|pizza|dumplings?|tacos?|oysters?|wine|beer|brewery|cider|cocktails?|coffee|chocolate|cheese|pop-?up|feast|supper|farmers market|eats|munchies|bbq|noodles?|ramen|dessert|donuts?|bagels?|food truck)\b/i },
  { id: 'music', label: 'Music', min: 2, cats: { Music: 4 }, kwW: 4,
    kw: /\b(concerts?|jazz|live music|band|dj set|orchestra|choir|chorus|choral|symphony|open mic|singers?|songwriters?|folk|hip.?hop|salsa|quartet|recital|karaoke|pops|carols?|caroling|blues|bluegrass|opera|jam session)\b/i },
  { id: 'community', label: 'Community & strolls', min: 2, cats: { 'Festivals & Fairs': 4, Outside: 3, Nature: 3, 'Social Good': 2.5, Meetup: 1, Seasonal: 1 }, kwW: 4,
    kw: /\b(stroll|walking tour|walk|neighbou?rhood|block party|community|festival|fair|holiday market|makers market|artisan market|craft market|flea|bazaar|parade|tree lighting|lighting|volunteer|garden|open studios|potluck|swap|clean-?up|meetup)\b/i },
  { id: 'arts', label: 'Arts & shows', min: 0.5, cats: { Art: 1.5, Shows: 1.5, Movies: 1, Photoworthy: 0.5 } },
  { id: 'learn', label: 'Talks & classes', min: 0.5, cats: { History: 1.5, 'Lectures & Conferences': 1, Classes: 1, University: 1, Tech: 0.5, Innovation: 0.5 } },
  { id: 'active', label: 'Active', min: 0.5, cats: { 'Sports & Active Life': 1 } },
  { id: 'night', label: 'Nightlife', min: 0.5, cats: { Nightlife: 0.5, Party: 0.5 } },
];
const PROMO = /\b(guest ?list|bottle service|vip table|table service|ladies night|club night|open bar package)\b/i;
const KID_TITLE = /\b(kids?|kiddos?|children|child|toddlers?|bab(y|ies)|family|families|storytime|story time|tweens?|teens?|preschool(ers)?|little ones|youth|ages? \d|grades? \d|junior|montessori|daycare|school open house|stroller)\b/i;
const IMG = 'https://media.thebostoncalendar.com/images/c_fill,w_160,h_160,q_auto,fl_lossy/';
let THUMBS = false; // turned on once a test image loads (some previews block outside images)

// ---- state, remembered on this device --------------------------------------
const DEFAULTS = { when: 'today', free: false, ints: [], walk: 'any', sort: 'best', hideKids: false, ogMap: false, view: 'list' };
let state = { ...DEFAULTS };
try { state = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('paseo-v1') || '{}') }; } catch (e) { /* private mode */ }
const saveState = () => { try { localStorage.setItem('paseo-v1', JSON.stringify(state)); } catch (e) { /* ignore */ } };
let query = '';
let limits = {};
let DATA = null, ROUTES = {}, HOME = null, NOW = null;

// ---- dates and times (always Boston time) ------------------------------------
function nyNow() {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' });
  const p = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, mins: (+p.hour % 24) * 60 + (+p.minute), dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}
const utc = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const addDays = (iso, n) => { const t = utc(iso); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const fmtDate = (iso, opts) => utc(iso).toLocaleDateString('en-US', { timeZone: 'UTC', ...opts });
function fmtDay(iso) {
  if (iso === NOW.date) return 'Today';
  if (iso === addDays(NOW.date, 1)) return 'Tomorrow';
  return fmtDate(iso, { weekday: 'short', month: 'short', day: 'numeric' });
}
function fmtTime(t) {
  const [h, m] = t.split(':').map(Number);
  const h12 = h % 12 || 12, ap = h >= 12 ? 'PM' : 'AM';
  return m ? `${h12}:${String(m).padStart(2, '0')} ${ap}` : `${h12} ${ap}`;
}
function range(when) {
  const T = NOW.date, dow = NOW.dow;
  if (when === 'tomorrow') return { from: addDays(T, 1), to: addDays(T, 1) };
  if (when === 'week') return { from: T, to: addDays(T, (7 - dow) % 7) };
  if (when === 'next7') return { from: T, to: addDays(T, 6) };
  if (when === 'weekend') {
    if (dow === 0) return { from: T, to: T };
    if (dow === 6) return { from: T, to: addDays(T, 1) };
    const fri = addDays(T, 5 - dow);
    return { from: fri, to: addDays(fri, 2), friEve: fri };
  }
  return { from: T, to: T };
}
// Is this occurrence inside the range and not over yet?
function occOk(o, r) {
  const [d, s, e] = o;
  if (d < r.from || d > r.to || d < NOW.date) return false;
  if (r.friEve && d === r.friEve && s && toMin(s) < 17 * 60) return false;
  if (d === NOW.date) {
    if (e) { let em = toMin(e); if (s && em <= toMin(s)) em += 1440; return em > NOW.mins; }
    if (s) return toMin(s) >= NOW.mins - 60;
  }
  return true;
}

// ---- formatting ---------------------------------------------------------------
const miles = (m) => (m / 1609.34 < 0.1 ? '0.1' : (m / 1609.34).toFixed(1)) + ' mi';
function dur(sec) { const m = Math.max(1, Math.round(sec / 60)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} hr${m % 60 ? ' ' + (m % 60) + ' min' : ''}`; }
const money = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));
const WALK_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="9" cy="2.6" r="1.8" fill="currentColor"/><path d="M8.6 5.4 6.4 7.2 5.6 10M8.6 5.4l1 4 2.2 1.6M7.8 9.4 6.2 14.4M9.6 9.4l1.4 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" fill="none"/></svg>';

function priceHtml(ev) {
  const p = ev.p || {};
  if (p.f) {
    const note = p.l && p.l.toLowerCase() !== 'free' ? `<span class="pnote" title="${esc(p.l)}">${esc(p.l.length > 34 ? p.l.slice(0, 32) + '…' : p.l)}</span>` : '';
    return `<span class="price free">Free</span>${note}`;
  }
  if (p.l) {
    const short = p.l.length <= 16 ? p.l : (p.n != null ? `From $${money(p.n)}` : 'See listing');
    return `<span class="price paid" title="${esc(p.l)}">${esc(short)}</span>`;
  }
  return '<span class="price unk">Price in listing</span>';
}
function walkHtml(ev) {
  if (ev.virtual) return '<span class="walk">Online</span>';
  if (ev.ws) return `<span class="walk">${WALK_ICON}${miles(ev.wm)} · ${dur(ev.ws)} walk</span>`;
  if (ev.km != null) return `<span class="walk" title="Straight-line distance">${(ev.km * 0.6214).toFixed(1)} mi away</span>`;
  return '<span class="walk">Location in listing</span>';
}
function gmaps(ev) {
  const dest = ev.a ? `${ev.v ? ev.v + ', ' : ''}${ev.a}` : `${ev.lat},${ev.lng}`;
  return `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(HOME.address)}&destination=${encodeURIComponent(dest)}&travelmode=walking`;
}

// ---- prepare events once --------------------------------------------------------
function prep(ev) {
  const cats = ev.c || [];
  const scores = INTERESTS.map((i) => {
    let v = 0;
    for (const c of cats) if (i.cats[c]) v = Math.max(v, i.cats[c]);
    if (i.kw && i.kw.test(ev.t)) v = Math.max(v, i.kwW);
    return [i, v];
  });
  ev.ints = scores.filter(([i, v]) => v >= i.min).map(([i]) => i.id);
  ev.tagList = scores.filter(([i, v]) => v >= i.min).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([i]) => i.label);
  const top = scores.map(([, v]) => v).sort((a, b) => b - a);
  let s = top[0] + 0.5 * top[1] + 0.25 * top[2];
  ev.kid = KID_TITLE.test(ev.t) || !!ev.kd;
  ev.virtual = cats.includes('Virtual') || /\b(virtual|online only|webinar|via zoom)\b/i.test(ev.t);
  ev.free = !!(ev.p && ev.p.f);
  ev.walkMin = ev.ws ? ev.ws / 60 : (ev.km != null ? (ev.km * 1.3) / 4.8 * 60 : null);
  if (cats.includes('Date Idea')) s += 0.5;
  const w = ev.walkMin;
  if (ev.virtual) s -= 4;
  else if (w != null) s += w <= 30 ? 2.5 : w <= 60 ? 2 : w <= 90 ? 1.2 : w <= 120 ? 0.4 : -1;
  if (ev.kid) s -= 8;
  if (PROMO.test(ev.t)) s -= 3;
  ev.score = s;
  ev.hay = `${ev.t} ${ev.v} ${ev.a} ${cats.join(' ')}`.toLowerCase();
  ev.key = ev.k || (ev.lat != null ? `${ev.lat},${ev.lng}` : null);
}

// ---- filtering and ranking ---------------------------------------------------------
function compute() {
  NOW = nyNow();
  const r = range(state.when);
  const timed = [], ongoing = [];
  for (const ev of DATA.events) {
    if (state.free && !ev.free) continue;
    if (state.hideKids && ev.kid) continue;
    if (state.ints.length && !state.ints.some((i) => ev.ints.includes(i))) continue;
    if (state.walk !== 'any' && !(ev.walkMin != null && !ev.virtual && ev.walkMin <= +state.walk)) continue;
    if (query && !ev.hay.includes(query)) continue;
    const hits = ev.o.filter((o) => occOk(o, r));
    if (!hits.length) continue;
    (ev.og ? ongoing : timed).push({ ev, next: hits[0], more: hits.length - 1 });
  }
  const startKey = (it) => it.next[0] + (it.next[1] || '99:99');
  const cmp = {
    best: (a, b) => b.ev.score - a.ev.score || startKey(a).localeCompare(startKey(b)),
    soon: (a, b) => startKey(a).localeCompare(startKey(b)) || b.ev.score - a.ev.score,
    near: (a, b) => (a.ev.walkMin ?? 1e9) - (b.ev.walkMin ?? 1e9) || b.ev.score - a.ev.score,
  }[state.sort];
  const ogCmp = state.sort === 'near' ? cmp : (a, b) => b.ev.score - a.ev.score || (a.ev.walkMin ?? 1e9) - (b.ev.walkMin ?? 1e9);
  timed.sort(cmp); ongoing.sort(ogCmp);
  return {
    r,
    free: timed.filter((x) => x.ev.free),
    paid: timed.filter((x) => !x.ev.free),
    ongoing: [...ongoing.filter((x) => x.ev.free), ...ongoing.filter((x) => !x.ev.free)],
  };
}

// ---- list rendering --------------------------------------------------------------------
function card(it) {
  const ev = it.ev, [d, s, e] = it.next;
  let big, small;
  if (ev.og) {
    big = ev.hrs ? fmtTime(ev.hrs[0]) : 'Daily';
    small = ev.until ? `Through ${fmtDate(ev.until, { month: 'short', day: 'numeric' })}` : 'Ongoing';
  } else {
    big = s ? fmtTime(s) : 'All day';
    small = fmtDay(d);
  }
  const end = !ev.og && e ? `<span class="end">until ${fmtTime(e)}</span>` : (ev.og && ev.hrs && ev.hrs[1] ? `<span class="end">until ${fmtTime(ev.hrs[1])}</span>` : '');
  const tags = [...ev.tagList];
  if (ev.rep) tags.push(`Repeats ${ev.rep}`);
  if (it.more > 0) tags.push(`+${it.more} more day${it.more > 1 ? 's' : ''}`);
  if (ev.kid) tags.push('Kids');
  const url = `${DATA.source}/events/${encodeURIComponent(ev.id)}`;
  const canRoute = ev.lat != null && !ev.virtual;
  return `<article class="ev" data-id="${esc(ev.id)}">
    <div class="when"><b>${esc(big)}</b><span>${esc(small)}</span>${end}</div>
    <div>
      <h3><a href="${esc(url)}" target="_blank" rel="noopener">${esc(ev.t)}</a></h3>
      <p class="where">${esc(ev.v)}${ev.a && ev.a !== ev.v ? ' · ' + esc(ev.a) : ''}</p>
      <div class="facts">${priceHtml(ev)}${walkHtml(ev)}${tags.length ? `<span class="tags">${esc(tags.join(' · '))}</span>` : ''}</div>
      <div class="acts">${canRoute ? `<button type="button" class="btn primary" data-route="${esc(ev.id)}">${WALK_ICON}Show walk</button><a class="btn" href="${esc(gmaps(ev))}" target="_blank" rel="noopener">Google Maps ↗</a>` : ''}<a class="btn listing" href="${esc(url)}" target="_blank" rel="noopener">Listing ↗</a></div>
    </div>
    ${THUMBS && ev.img ? `<img class="thumb" src="${esc(IMG + ev.img)}" alt="" loading="lazy">` : '<span></span>'}
  </article>`;
}
function section(id, title, note, items, open) {
  const lim = limits[id] || 40;
  const body = items.slice(0, lim).map(card).join('');
  const more = items.length > lim ? `<button type="button" class="btn showmore" data-more="${id}">Show ${Math.min(40, items.length - lim)} more of ${items.length - lim}</button>` : '';
  if (id === 'ongoing') {
    return `<details class="sec" id="sec-${id}"${open ? ' open' : ''}><summary>${esc(title)}<small>${items.length} · free first</small></summary><p class="note">${esc(note)}</p>${body}${more}</details>`;
  }
  return `<section class="sec" id="sec-${id}"><h2>${esc(title)} <small>${items.length}</small></h2>${note ? `<p class="note">${esc(note)}</p>` : ''}${body}${more}</section>`;
}
let last = null;
let ogOpen = false;
function render() {
  last = compute();
  const { free, paid, ongoing } = last;
  const label = WHEN.find((w) => w[0] === state.when)[1];
  const n = free.length + paid.length;
  const near = [...free, ...paid].filter((x) => x.ev.walkMin != null && !x.ev.virtual && x.ev.walkMin <= 30).length;
  const active = (state.free ? 1 : 0) + state.ints.length + (state.walk !== 'any' ? 1 : 0) + (state.hideKids ? 1 : 0) + (query ? 1 : 0);
  $('#filtersBtn').textContent = active ? `Filters · ${active}` : 'Filters';
  $('#summary').innerHTML = `<b>${esc(label)}</b> · ${n} event${n === 1 ? '' : 's'} · ${free.length} free · ${near} within a 30-min walk · ${ongoing.length} ongoing`;
  let html = '';
  if (!n && !ongoing.length) html = '<p class="empty">Nothing matches these filters. Try a longer walk, another day, or fewer filters.</p>';
  if (free.length) html += section('free', 'Free', '', free);
  if (paid.length) html += section('paid', 'Paid', '', paid);
  if (!n && ongoing.length) html += '<p class="empty">No one-off events left for this filter, but there is plenty ongoing below.</p>';
  if (ongoing.length) html += section('ongoing', 'Ongoing this week', 'Exhibits, runs and multi-day events you can catch any day in this range.', ongoing, ogOpen);
  $('#list').innerHTML = html;
  drawMarkers();
}

// ---- map ------------------------------------------------------------------------------------
let map, pinLayer, routeLayer, markers = new Map(), basemapOn = false;
function initMap() {
  map = L.map('map', { zoomControl: true, attributionControl: true }).setView([HOME.lat, HOME.lng], 14);
  const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  let ok = 0, bad = 0;
  tiles.on('tileload', () => { ok++; });
  tiles.on('tileerror', () => { bad++; if (bad >= 3 && !ok && !basemapOn) { basemapOn = true; map.removeLayer(tiles); drawFallbackStreets(); } });

  [1, 2, 3].forEach((mi) => {
    L.circle([HOME.lat, HOME.lng], { radius: mi * 1609.34, color: '#a8382a', weight: 1.2, opacity: 0.55, dashArray: '3 7', fill: false, interactive: false }).addTo(map);
    const lat = HOME.lat + (mi * 1609.34) / 111320;
    L.marker([lat, HOME.lng], { interactive: false, icon: L.divIcon({ className: '', iconSize: null, html: `<div class="ringlbl">${mi} mi</div>` }) }).addTo(map);
  });
  L.marker([HOME.lat, HOME.lng], {
    zIndexOffset: 2000, title: HOME.address,
    icon: L.divIcon({ className: '', iconSize: null, html: '<div class="homepin"><svg viewBox="0 0 16 16"><path d="M2 8 8 2.5 14 8M4 7v6.5h3v-4h2v4h3V7" stroke="#fff" stroke-width="1.8" fill="none" stroke-linejoin="round"/></svg></div>' }),
  }).addTo(map).bindTooltip(`Home · ${esc(HOME.address)}`);
  pinLayer = L.layerGroup().addTo(map);
  // Leaflet stops clicks inside popups from bubbling, so listen in the capture phase.
  map.getContainer().addEventListener('click', (ev) => {
    const b = ev.target.closest('.leaflet-popup [data-route]');
    if (b) showRoute(b.dataset.route);
  }, true);
}

// Fallback when tile images can't load (for example inside a preview frame):
// draw the streets of every walking route from home, plus neighborhood names.
const HOODS = [
  [42.3412, -71.0752, 'South End'], [42.3503, -71.0810, 'Back Bay'], [42.3588, -71.0707, 'Beacon Hill'],
  [42.3647, -71.0542, 'North End'], [42.3555, -71.0605, 'Downtown'], [42.3501, -71.0624, 'Chinatown'],
  [42.3505, -71.0430, 'Seaport'], [42.3334, -71.0495, 'South Boston'], [42.3453, -71.0995, 'Fenway'],
  [42.3290, -71.0840, 'Roxbury'], [42.3016, -71.0676, 'Dorchester'], [42.3097, -71.1151, 'Jamaica Plain'],
  [42.3330, -71.1030, 'Mission Hill'], [42.3782, -71.0602, 'Charlestown'], [42.3702, -71.0389, 'East Boston'],
  [42.3629, -71.0901, 'Kendall Sq'], [42.3654, -71.1037, 'Central Sq'], [42.3736, -71.1190, 'Harvard Sq'],
  [42.3876, -71.0995, 'Somerville'], [42.3318, -71.1212, 'Brookline'], [42.3539, -71.1337, 'Allston'],
];
function drawFallbackStreets() {
  const dark = document.documentElement.dataset.theme === 'dark' || (document.documentElement.dataset.theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  const canvas = L.canvas({ padding: 0.4 });
  const g = L.layerGroup();
  Object.values(ROUTES).forEach((enc) => L.polyline(decode(enc), { renderer: canvas, color: dark ? '#3a3d46' : '#d9d3c8', weight: 2.2, interactive: false }).addTo(g));
  g.addTo(map);
  HOODS.forEach(([lat, lng, name]) => L.marker([lat, lng], { interactive: false, icon: L.divIcon({ className: '', iconSize: null, html: `<div class="hoodlbl">${esc(name)}</div>` }) }).addTo(map));
  map.attributionControl.addAttribution('Streets from walking routes (OpenStreetMap, FOSSGIS)');
}

function drawMarkers() {
  if (!map || !last) return;
  pinLayer.clearLayers();
  markers.clear();
  const items = [...last.free, ...last.paid, ...(state.ogMap ? last.ongoing : [])];
  const groups = new Map();
  for (const it of items) {
    const ev = it.ev;
    if (ev.lat == null || ev.virtual) continue;
    if (!groups.has(ev.key)) groups.set(ev.key, []);
    groups.get(ev.key).push(it);
  }
  for (const [key, arr] of groups) {
    const anyFree = arr.some((i) => i.ev.free);
    const paidNums = arr.filter((i) => !i.ev.free && i.ev.p && i.ev.p.n != null).map((i) => i.ev.p.n);
    const label = anyFree ? 'Free' : paidNums.length ? `$${money(Math.min(...paidNums))}` : '$';
    const allOg = arr.every((i) => i.ev.og);
    const m = L.marker([arr[0].ev.lat, arr[0].ev.lng], {
      riseOnHover: true,
      icon: L.divIcon({ className: '', iconSize: null, html: `<div class="pin ${anyFree ? 'free' : 'paid'}${allOg ? ' og' : ''}">${esc(label)}${arr.length > 1 ? `<i>${arr.length}</i>` : ''}</div>` }),
    });
    m.bindPopup(() => popupHtml(arr), { maxWidth: 290, minWidth: 220 });
    m.on('click', () => highlightCards(arr.map((i) => i.ev.id)));
    m.addTo(pinLayer);
    markers.set(key, m);
  }
}
function popupHtml(arr) {
  const ev0 = arr[0].ev;
  const walk = ev0.ws ? `${miles(ev0.wm)} · ${dur(ev0.ws)} walk` : '';
  const rows = arr.slice(0, 12).map(({ ev, next }) => {
    const when = ev.og ? (ev.until ? `Through ${fmtDate(ev.until, { month: 'short', day: 'numeric' })}` : 'Ongoing') : `${fmtDay(next[0])}${next[1] ? ', ' + fmtTime(next[1]) : ''}`;
    const price = ev.free ? 'Free' : (ev.p && ev.p.l ? (ev.p.l.length <= 16 ? ev.p.l : (ev.p.n != null ? `From $${money(ev.p.n)}` : 'See listing')) : 'See listing');
    return `<li><b><a href="${esc(`${DATA.source}/events/${encodeURIComponent(ev.id)}`)}" target="_blank" rel="noopener">${esc(ev.t)} ↗</a></b><span>${esc(when)} · ${esc(price)}</span></li>`;
  }).join('');
  return `<div class="pop"><h4>${esc(ev0.v || 'Venue')}${walk ? `<br><span style="font-weight:600;color:#1b5e8c">${esc(walk)}</span>` : ''}</h4><ul>${rows}</ul>${arr.length > 12 ? `<p>+${arr.length - 12} more in the list</p>` : ''}<button type="button" class="btn primary" data-route="${esc(ev0.id)}">Show walk</button></div>`;
}
function highlightCards(ids) {
  document.querySelectorAll('.ev.on').forEach((x) => x.classList.remove('on'));
  ids.forEach((id) => { const el = document.querySelector(`.ev[data-id="${CSS.escape(id)}"]`); if (el) el.classList.add('on'); });
}
function hotPin(ev, on) {
  const m = ev && markers.get(ev.key);
  const el = m && m.getElement() && m.getElement().querySelector('.pin');
  if (!el) return;
  el.classList.toggle('hot', on);
  m.setZIndexOffset(on ? 1500 : 0);
}

function decode(str) {
  const pts = []; let i = 0, lat = 0, lng = 0;
  while (i < str.length) {
    for (let k = 0; k < 2; k++) {
      let shift = 0, result = 0, b;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const d = result & 1 ? ~(result >> 1) : result >> 1;
      if (k === 0) lat += d; else lng += d;
    }
    pts.push([lat / 1e5, lng / 1e5]);
  }
  return pts;
}
const byId = new Map();
async function showRoute(id) {
  const ev = byId.get(id);
  if (!ev || ev.lat == null || !map) return;
  if (window.innerWidth <= 900 && state.view !== 'map') {
    setView('map');
    await new Promise((r) => setTimeout(r, 80));
    map.invalidateSize();
  }
  if (routeLayer) map.removeLayer(routeLayer);
  let pts = ev.k && ROUTES[ev.k] ? decode(ROUTES[ev.k]) : null;
  let m = ev.wm, s = ev.ws;
  if (!pts) {
    try {
      const res = await fetch(`${ROUTER}/${HOME.lng},${HOME.lat};${ev.lng},${ev.lat}?overview=full&geometries=polyline`);
      const j = await res.json();
      pts = decode(j.routes[0].geometry); m = j.routes[0].distance; s = j.routes[0].duration;
    } catch (e) { /* fall back to a straight line */ }
  }
  const straight = !pts;
  if (straight) pts = [[HOME.lat, HOME.lng], [ev.lat, ev.lng]];
  routeLayer = L.layerGroup([
    L.polyline(pts, { color: '#ffffff', weight: 9, opacity: 0.95, interactive: false }),
    L.polyline(pts, { color: '#1b5e8c', weight: 5, dashArray: straight ? '7 9' : null, interactive: false }),
  ]).addTo(map);
  map.fitBounds(L.latLngBounds(pts).pad(0.18), { maxZoom: 16 });
  const facts = s ? `${miles(m)} · ${dur(s)} walk` : `${(ev.km * 0.6214).toFixed(1)} mi as the crow flies`;
  const box = $('#routebox');
  box.innerHTML = `<button type="button" class="x" aria-label="Clear route">×</button><h4>${esc(ev.v || ev.t)}</h4><div class="big">${esc(facts)}</div><p>${esc(ev.t)}</p><div class="acts"><a class="btn primary" href="${esc(gmaps(ev))}" target="_blank" rel="noopener">Open in Google Maps ↗</a></div>${straight ? '<p style="margin-top:6px">Too far for a walking route here; Google Maps has transit options.</p>' : ''}`;
  box.hidden = false;
  box.querySelector('.x').onclick = () => { box.hidden = true; map.removeLayer(routeLayer); routeLayer = null; };
  hotPin(ev, true);
  setTimeout(() => hotPin(ev, false), 2500);
}

// ---- controls ---------------------------------------------------------------------------------
function buildControls() {
  $('#when').innerHTML = WHEN.map(([id, label]) => `<button type="button" data-when="${id}" aria-pressed="${state.when === id}">${label}</button>`).join('');
  $('#chips').insertAdjacentHTML('beforeend', INTERESTS.map((i) => `<button type="button" class="chip" data-int="${i.id}" aria-pressed="${state.ints.includes(i.id)}">${esc(i.label)}</button>`).join(''));
  $('#walk').innerHTML = WALKS.map(([v, l]) => `<option value="${v}"${state.walk === v ? ' selected' : ''}>${l}</option>`).join('');
  $('#sort').innerHTML = SORTS.map(([v, l]) => `<option value="${v}"${state.sort === v ? ' selected' : ''}>${l}</option>`).join('');
  $('#free').setAttribute('aria-pressed', state.free);
  $('#kids').setAttribute('aria-pressed', state.hideKids);
  $('#ogmap').checked = state.ogMap;

  const changed = () => { limits = {}; saveState(); render(); };
  $('#when').addEventListener('click', (e) => {
    const b = e.target.closest('[data-when]'); if (!b) return;
    state.when = b.dataset.when;
    $('#when').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x === b));
    changed();
  });
  $('#chips').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.id === 'free') state.free = !state.free;
    else { const id = b.dataset.int; state.ints = state.ints.includes(id) ? state.ints.filter((x) => x !== id) : [...state.ints, id]; }
    b.setAttribute('aria-pressed', b.id === 'free' ? state.free : state.ints.includes(b.dataset.int));
    changed();
  });
  $('#kids').addEventListener('click', (e) => { state.hideKids = !state.hideKids; e.currentTarget.setAttribute('aria-pressed', state.hideKids); changed(); });
  $('#walk').addEventListener('change', (e) => { state.walk = e.target.value; changed(); });
  $('#sort').addEventListener('change', (e) => { state.sort = e.target.value; changed(); });
  $('#ogmap').addEventListener('change', (e) => { state.ogMap = e.target.checked; saveState(); drawMarkers(); });
  let t;
  $('#q').addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => { query = e.target.value.trim().toLowerCase(); limits = {}; render(); }, 180); });
  $('#filtersBtn').addEventListener('click', () => { const c = $('#controls'); c.classList.toggle('open'); $('#filtersBtn').setAttribute('aria-expanded', c.classList.contains('open')); });
  $('#viewswitch').addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b) setView(b.dataset.view); });

  const list = $('#list');
  list.addEventListener('error', (e) => { if (e.target.tagName === 'IMG') e.target.remove(); }, true);
  list.addEventListener('click', (e) => {
    const r = e.target.closest('[data-route]');
    if (r) { showRoute(r.dataset.route); return; }
    const m = e.target.closest('[data-more]');
    if (m) { limits[m.dataset.more] = (limits[m.dataset.more] || 40) + 40; render(); }
  });
  list.addEventListener('toggle', (e) => { if (e.target.id === 'sec-ongoing') ogOpen = e.target.open; }, true);
  list.addEventListener('mouseover', (e) => { const c = e.target.closest('.ev'); if (c && c !== list._hot) { if (list._hot) hotPin(byId.get(list._hot.dataset.id), false); list._hot = c; hotPin(byId.get(c.dataset.id), true); } });
  list.addEventListener('mouseleave', () => { if (list._hot) { hotPin(byId.get(list._hot.dataset.id), false); list._hot = null; } });

  const ctl = $('#controls');
  new ResizeObserver(() => document.documentElement.style.setProperty('--ctl', ctl.offsetHeight + 'px')).observe(ctl);
}
function setView(v) {
  state.view = v;
  document.body.classList.toggle('mapview', v === 'map');
  $('#viewswitch').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x.dataset.view === v));
  saveState();
  if (map) setTimeout(() => map.invalidateSize(), 50);
}

// ---- start --------------------------------------------------------------------------------------
async function start() {
  buildControls();
  setView(window.innerWidth <= 900 ? state.view : 'list');
  try {
    const [ev, rt] = await Promise.all([
      fetch('data/events.json').then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }),
      fetch('data/routes.json').then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
    ]);
    DATA = ev; ROUTES = rt; HOME = ev.home;
  } catch (e) {
    $('#list').innerHTML = '<p class="empty">Could not load the events file. If you opened this page straight from your computer, run it through a local web server or the deployed site instead.</p>';
    $('#meta').textContent = 'No data loaded';
    return;
  }
  DATA.events.forEach((ev) => { prep(ev); byId.set(ev.id, ev); });
  const g = new Date(DATA.generated);
  const hoursOld = (Date.now() - g.getTime()) / 36e5;
  const stamp = esc(g.toLocaleString('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
  $('#meta').innerHTML = hoursOld > 30
    ? `<b class="stale">Events last pulled ${stamp}</b><br>From ${esc(HOME.address)}`
    : `Updated ${stamp}<br>From ${esc(HOME.address)}`;
  NOW = nyNow();
  if (typeof L !== 'undefined') initMap();
  else $('#map').innerHTML = '<p class="empty">The map could not load. The list still works.</p>';
  render();
  const probe = DATA.events.find((e) => e.img);
  if (probe) { const im = new Image(); im.onload = () => { THUMBS = true; render(); }; im.src = IMG + probe.img; }
  // keep "today" honest if the tab stays open
  setInterval(() => { const n = nyNow(); if (n.date !== NOW.date || n.mins - NOW.mins >= 10) render(); }, 5 * 60 * 1000);
}
start();
}
