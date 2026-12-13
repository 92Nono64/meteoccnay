/* MétéoTrace CCNAY 2.1
 * Refonte de la 2.0 : interface à onglets, recherche OpenStreetMap le long du tracé,
 * météo groupée, distance au tracé réelle, Leaflet embarqué (fonctionne dans l'APK).
 */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const form = $('mtForm'), fileInput = $('gpxInput'), speedSelect = $('speedSelect');

  // ------------------------------------------------------------------ utilitaires
  const fmt = (n, d = 0) => (Number.isFinite(n) ? n.toLocaleString('fr-FR', { maximumFractionDigits: d, minimumFractionDigits: 0 }) : '—');
  const fmtTime = (date) => date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const fmtDist = (m) => (m >= 1000 ? `${fmt(m / 1000, 1)} km` : `${Math.round(m)} m`);

  // AbortSignal.timeout() n'existe pas sur les WebView Android anciennes : c'était
  // une cause d'échec systématique des recherches dans la 2.0.
  function timeoutSignal(ms) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), ms);
    return ctrl.signal;
  }

  let toastTimer = null;
  function setStatus(message, type = 'info', sticky = false) {
    const box = $('appStatus');
    clearTimeout(toastTimer);
    box.textContent = message || '';
    box.className = `toast ${type}`;
    box.hidden = !message;
    if (message && !sticky) toastTimer = setTimeout(() => { box.hidden = true; }, type === 'error' ? 9000 : 5000);
  }
  $('appStatus').addEventListener('click', () => { $('appStatus').hidden = true; });

  // ------------------------------------------------------------------ état
  let track = null;            // { points, distance, gain, loss, min, max, name }
  let routeIdx = null;         // index géométrique pour la distance au tracé
  let lastAnalysis = null;
  let lastRows = [];
  let refreshTimer = null, lastRefreshAt = 0, refreshInProgress = false;
  let routeMap = null, routeLayer = null, weatherLayer = null, poiLayer = null, baseMapLayer = null;
  let kmCursorMarker = null, pendingFit = false, routeBounds = null;
  let currentGpsPosition = null;
  const mapMarkersByKm = new Map();
  const REFRESH_INTERVAL_MS = 15 * 60 * 1000;

  // ------------------------------------------------------------------ thème
  const themeToggle = $('themeToggle');
  function applyTheme(theme) {
    const night = theme === 'night';
    document.documentElement.dataset.theme = night ? 'night' : 'day';
    themeToggle.setAttribute('aria-pressed', String(night));
    themeToggle.setAttribute('aria-label', night ? 'Activer le mode jour' : 'Activer le mode nuit');
    themeToggle.firstElementChild.textContent = night ? '☀' : '☾';
    try { localStorage.setItem('meteotrace-theme', theme); } catch (_e) {}
  }
  let savedTheme = null;
  try { savedTheme = localStorage.getItem('meteotrace-theme'); } catch (_e) {}
  applyTheme(savedTheme || (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'night' : 'day'));
  themeToggle.addEventListener('click', () => applyTheme(document.documentElement.dataset.theme === 'night' ? 'day' : 'night'));

  // ------------------------------------------------------------------ navigation par onglets
  let currentView = 'prep';
  function showView(name) {
    if (!$(`view-${name}`)) return;
    currentView = name;
    document.querySelectorAll('.view').forEach(v => v.classList.toggle('is-active', v.id === `view-${name}`));
    document.querySelectorAll('[data-view]').forEach(b => {
      const on = b.dataset.view === name;
      b.classList.toggle('is-active', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    if (name === 'map') {
      if (initRouteMap()) {
        setTimeout(() => {
          routeMap.invalidateSize({ pan: false });
          if (pendingFit && routeBounds) { routeMap.fitBounds(routeBounds, { padding: [30, 30], maxZoom: 14 }); pendingFit = false; }
        }, 60);
      }
    } else {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    try { history.replaceState(null, '', `#${name}`); } catch (_e) {}
  }
  document.querySelectorAll('[data-view]').forEach(b => b.addEventListener('click', () => showView(b.dataset.view)));
  document.querySelectorAll('[data-goto]').forEach(b => b.addEventListener('click', () => showView(b.dataset.goto)));

  // ------------------------------------------------------------------ formulaire
  const speeds = {
    cyclotouriste: [16, 18, 20, 22, 24, 26],
    cyclosportive: [24, 26, 28, 30, 32],
    brm: [15, 18, 20, 22, 24],
    gravel: [14, 16, 18, 20, 22],
    pedestre: [3, 4, 5, 6, 7]
  };
  const practice = () => document.querySelector('input[name="practice"]:checked')?.value || 'cyclotouriste';
  function setSpeeds() {
    const vals = speeds[practice()] || speeds.cyclotouriste;
    const old = Number(speedSelect.value);
    speedSelect.innerHTML = vals.map(v => `<option value="${v}">${v} km/h</option>`).join('') + '<option value="custom">Autre…</option>';
    speedSelect.value = String(vals.includes(old) ? old : vals[Math.floor(vals.length / 2)]);
    $('customSpeedWrap').hidden = true;
  }
  document.querySelectorAll('input[name="practice"]').forEach(r => r.addEventListener('change', setSpeeds));
  setSpeeds();
  speedSelect.addEventListener('change', () => { $('customSpeedWrap').hidden = speedSelect.value !== 'custom'; });
  $('dateInput').value = isoDay(new Date());
  $('dateInput').max = isoDay(new Date(Date.now() + 15 * 86400000));
  $('dateInput').min = isoDay(new Date());

  // Fichier : sélection, glisser-déposer, et mémorisation du dernier parcours.
  let selectedFile = null; // { name, text }
  const dropzone = $('dropzone');
  function showSelectedFile(name, sizeKo, remembered = false) {
    dropzone.classList.add('has-file');
    $('dzTitle').textContent = `✓ ${name}`;
    $('dzSub').textContent = remembered ? 'Dernier parcours utilisé · touchez pour en choisir un autre' : `${sizeKo} Ko · touchez pour changer`;
  }
  async function acceptFile(f) {
    if (!f) return;
    if (!/\.gpx$/i.test(f.name)) { setStatus('Format non reconnu : choisissez un fichier .gpx.', 'error'); return; }
    const text = await f.text();
    selectedFile = { name: f.name, text };
    showSelectedFile(f.name, Math.round(f.size / 1024));
    try { if (text.length < 2_500_000) localStorage.setItem('meteotrace-last-gpx', JSON.stringify(selectedFile)); } catch (_e) {}
  }
  fileInput.addEventListener('change', () => acceptFile(fileInput.files?.[0]));
  ['dragenter', 'dragover'].forEach(ev => dropzone.addEventListener(ev, e => { e.preventDefault(); dropzone.classList.add('is-over'); }));
  ['dragleave', 'drop'].forEach(ev => dropzone.addEventListener(ev, e => { e.preventDefault(); dropzone.classList.remove('is-over'); }));
  dropzone.addEventListener('drop', e => acceptFile(e.dataTransfer?.files?.[0]));
  try {
    const saved = JSON.parse(localStorage.getItem('meteotrace-last-gpx') || 'null');
    if (saved?.text && saved?.name) { selectedFile = saved; showSelectedFile(saved.name, 0, true); }
  } catch (_e) {}

  // ------------------------------------------------------------------ GPX & géométrie
  function parseGPX(text) {
    const xml = new DOMParser().parseFromString(text, 'application/xml');
    if (xml.querySelector('parsererror')) throw Error('Le fichier GPX est illisible ou mal formé.');
    let nodes = [...xml.getElementsByTagNameNS('*', 'trkpt')];
    if (!nodes.length) nodes = [...xml.getElementsByTagNameNS('*', 'rtept')]; // ne pas mélanger trace et itinéraire
    if (!nodes.length) throw Error('Aucun point GPS trouvé dans ce fichier (ni trace, ni itinéraire).');
    const points = nodes.map(n => ({
      lat: Number(n.getAttribute('lat')),
      lon: Number(n.getAttribute('lon')),
      ele: parseFloat(n.getElementsByTagNameNS('*', 'ele')[0]?.textContent)
    })).filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180 && !(p.lat === 0 && p.lon === 0));
    if (points.length < 2) throw Error('La trace doit contenir au moins deux points GPS valides.');
    // Dénivelé lissé (seuil 3 m) pour ne pas gonfler D+ avec le bruit GPS.
    let distance = 0, gain = 0, loss = 0, refEle = Number.isFinite(points[0].ele) ? points[0].ele : null;
    points[0].km = 0;
    for (let i = 1; i < points.length; i++) {
      distance += haversine(points[i - 1], points[i]);
      points[i].km = distance;
      const e = points[i].ele;
      if (Number.isFinite(e)) {
        if (refEle === null) refEle = e;
        else if (Math.abs(e - refEle) >= 3) { if (e > refEle) gain += e - refEle; else loss += refEle - e; refEle = e; }
      }
    }
    if (distance < 0.05) throw Error('La distance de la trace est trop courte.');
    const eles = points.map(p => p.ele).filter(Number.isFinite);
    const name = xml.getElementsByTagNameNS('*', 'name')[0]?.textContent?.trim() || '';
    return { points, distance, gain, loss, min: eles.length ? Math.min(...eles) : NaN, max: eles.length ? Math.max(...eles) : NaN, name };
  }

  function haversine(a, b) {
    const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
  }
  function bearing(a, b) {
    const r = Math.PI / 180;
    const y = Math.sin((b.lon - a.lon) * r) * Math.cos(b.lat * r);
    const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lon - a.lon) * r);
    return (Math.atan2(y, x) / r + 360) % 360;
  }
  function pointAtDistance(points, km) {
    if (km <= 0) return { ...points[0], km: 0 };
    let lo = 1, hi = points.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (points[mid].km < km) lo = mid + 1; else hi = mid; }
    const a = points[lo - 1], b = points[lo], span = b.km - a.km, t = span > 0 ? Math.min(1, (km - a.km) / span) : 0;
    return {
      lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t,
      ele: Number.isFinite(a.ele) && Number.isFinite(b.ele) ? a.ele + (b.ele - a.ele) * t : (Number.isFinite(a.ele) ? a.ele : b.ele), km
    };
  }
  function samplePoints(points, max = 200) {
    if (points.length <= max) return points;
    return Array.from({ length: max }, (_, i) => points[Math.round(i * (points.length - 1) / (max - 1))]);
  }

  // Projection locale en mètres : distance point → SEGMENT (et non plus point → sommet).
  function buildRouteIndex(points) {
    const lat0 = points.reduce((s, p) => s + p.lat, 0) / points.length;
    const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110574;
    const pts = [];
    let last = null;
    for (const p of points) { // on garde un sommet tous les ~10 m au minimum
      if (!last || haversine(last, p) * 1000 >= 10) { pts.push({ x: p.lon * kx, y: p.lat * ky, km: p.km }); last = p; }
    }
    const lp = points[points.length - 1];
    pts.push({ x: lp.lon * kx, y: lp.lat * ky, km: lp.km });
    return {
      kx, ky, pts,
      locate(lat, lon) {
        const px = lon * kx, py = lat * ky;
        let best = Infinity, bestKm = 0;
        for (let i = 1; i < pts.length; i++) {
          const a = pts[i - 1], b = pts[i];
          const dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy;
          let t = len2 ? ((px - a.x) * dx + (py - a.y) * dy) / len2 : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const qx = a.x + t * dx - px, qy = a.y + t * dy - py, d2 = qx * qx + qy * qy;
          if (d2 < best) { best = d2; bestKm = a.km + (b.km - a.km) * t; }
        }
        return { dist: Math.sqrt(best), km: bestKm };
      }
    };
  }

  // Douglas-Peucker (en mètres) pour envoyer un tracé léger au serveur Overpass.
  function simplify(points, tolM) {
    if (points.length < 3) return points.slice();
    const lat0 = points[0].lat, kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110574;
    const xy = points.map(p => [p.lon * kx, p.lat * ky]);
    const keep = new Uint8Array(points.length); keep[0] = keep[points.length - 1] = 1;
    const stack = [[0, points.length - 1]];
    while (stack.length) {
      const [s, e] = stack.pop();
      const [ax, ay] = xy[s], [bx, by] = xy[e], dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1;
      let maxD = -1, idx = -1;
      for (let i = s + 1; i < e; i++) {
        const d = Math.abs(dy * xy[i][0] - dx * xy[i][1] + bx * ay - by * ax) / len;
        if (d > maxD) { maxD = d; idx = i; }
      }
      if (maxD > tolM && idx > 0) { keep[idx] = 1; stack.push([s, idx], [idx, e]); }
    }
    return points.filter((_, i) => keep[i]);
  }

  // ------------------------------------------------------------------ météo (Open-Meteo)
  function weatherInterval(distance) { return distance <= 30 ? 2 : distance <= 100 ? 5 : distance <= 300 ? 10 : 20; }
  function makeWeatherSamples(t, interval) {
    const kms = [];
    for (let km = 0; km < t.distance; km += interval) kms.push(km);
    if (t.distance - kms[kms.length - 1] > interval * 0.3) kms.push(t.distance); else kms[kms.length - 1] = t.distance;
    return kms.map(km => pointAtDistance(t.points, km));
  }
  function weatherIcon(code) {
    if (code === 0) return '☀️';
    if ([1, 2].includes(code)) return '🌤️';
    if (code === 3) return '☁️';
    if ([45, 48].includes(code)) return '🌫️';
    if ([51, 53, 55, 56, 57].includes(code)) return '🌦️';
    if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return '🌧️';
    if ([71, 73, 75, 77, 85, 86].includes(code)) return '❄️';
    if ([95, 96, 99].includes(code)) return '⛈️';
    return '🌡️';
  }
  function weatherLabel(code) {
    if (code === 0) return 'Ciel dégagé';
    if ([1, 2].includes(code)) return 'Peu nuageux';
    if (code === 3) return 'Couvert';
    if ([45, 48].includes(code)) return 'Brouillard';
    if (code >= 51 && code <= 57) return 'Bruine';
    if (code >= 61 && code <= 67) return 'Pluie';
    if (code >= 71 && code <= 77) return 'Neige';
    if (code >= 80 && code <= 82) return 'Averses';
    if (code >= 85 && code <= 86) return 'Averses de neige';
    if (code >= 95) return 'Orage';
    return 'Variable';
  }
  const HOURLY = 'temperature_2m,apparent_temperature,precipitation_probability,precipitation,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m';

  // Une requête pour 50 points (au lieu d'une par point) : moins de refus « trop de requêtes ».
  async function getWeatherBatch(samples, startDate, endDate) {
    const out = [];
    for (let i = 0; i < samples.length; i += 50) {
      const chunk = samples.slice(i, i + 50);
      const url = new URL('https://api.open-meteo.com/v1/forecast');
      url.search = new URLSearchParams({
        latitude: chunk.map(p => p.lat.toFixed(4)).join(','),
        longitude: chunk.map(p => p.lon.toFixed(4)).join(','),
        hourly: HOURLY, daily: 'sunrise,sunset', timezone: 'auto', timeformat: 'unixtime',
        wind_speed_unit: 'kmh', start_date: startDate, end_date: endDate
      }).toString();
      let data = null, lastErr = null;
      for (let attempt = 0; attempt < 3 && !data; attempt++) {
        try {
          const res = await fetch(url, { signal: timeoutSignal(20000) });
          if (res.status === 429) { await sleep(1500 * (attempt + 1)); throw Error('Service météo saturé (429)'); }
          if (!res.ok) throw Error(`Service météo indisponible (HTTP ${res.status})`);
          data = await res.json();
        } catch (err) { lastErr = err; if (attempt < 2) await sleep(800); }
      }
      if (!data) throw lastErr || Error('Service météo indisponible');
      const list = Array.isArray(data) ? data : [data];
      if (list.length !== chunk.length) throw Error('Réponse météo incomplète.');
      out.push(...list);
    }
    return out;
  }
  function closestHour(hourly, when) {
    const target = when.getTime() / 1000;
    let best = 0, delta = Infinity;
    hourly.time.forEach((t, i) => { const d = Math.abs(t - target); if (d < delta) { delta = d; best = i; } });
    return best;
  }
  function windBadge(speed, dir, head) {
    const rel = ((dir - head + 540) % 360) - 180; // dir = d'où vient le vent
    const headwind = Math.cos(rel * Math.PI / 180) * speed;
    if (headwind > 12) return ['Vent de face fort', 'wind-bad'];
    if (headwind > 4) return ['Vent de face', 'wind-side'];
    if (headwind < -5) return ['Vent favorable', 'wind-good'];
    return ['Vent latéral', 'wind-side'];
  }

  async function fetchRouteWeather(a, announce = true) {
    if (refreshInProgress) return false;
    refreshInProgress = true;
    const refreshBtn = $('refreshNowBtn');
    refreshBtn.disabled = true;
    const t = a.track, interval = weatherInterval(t.distance);
    const samples = makeWeatherSamples(t, interval);
    const end = new Date(a.start.getTime() + t.distance / a.speed * 3600000);
    const maxDay = new Date(Date.now() + 15 * 86400000);
    const endDay = isoDay(end > maxDay ? maxDay : end); // sortie de nuit / BRM : on prend aussi le lendemain
    try {
      if (announce) setStatus(`Actualisation météo (${samples.length} points)…`, 'info', true);
      const results = await getWeatherBatch(samples, a.date, endDay < a.date ? a.date : endDay);
      const rows = samples.map((p, i) => {
        const d = results[i], h = d.hourly, eta = new Date(a.start.getTime() + p.km / a.speed * 3600000);
        const idx = closestHour(h, eta), next = samples[Math.min(i + 1, samples.length - 1)], prev = samples[Math.max(i - 1, 0)];
        const head = i < samples.length - 1 ? bearing(p, next) : bearing(prev, p);
        return {
          km: p.km, lat: p.lat, lon: p.lon, time: eta,
          temp: h.temperature_2m[idx], feels: h.apparent_temperature[idx], code: h.weather_code[idx],
          rain: h.precipitation_probability[idx], mm: h.precipitation[idx],
          windSpeed: h.wind_speed_10m[idx], windDir: h.wind_direction_10m[idx], gust: h.wind_gusts_10m[idx],
          wind: windBadge(h.wind_speed_10m[idx], h.wind_direction_10m[idx], head),
          sunset: d.daily?.sunset?.[0] ? new Date(d.daily.sunset[0] * 1000) : null,
          sunrise: d.daily?.sunrise?.[0] ? new Date(d.daily.sunrise[0] * 1000) : null
        };
      });
      lastRows = rows;
      renderSummary(a, rows);
      renderProfile(t, rows, interval);
      renderMap(t, rows, false);
      renderResults(rows, interval);
      lastRefreshAt = Date.now();
      updateRefreshLabel();
      $('weatherRefreshPanel').hidden = false;
      if (announce) setStatus(`Météo actualisée à ${fmtTime(new Date(lastRefreshAt))}.`, 'success');
      return true;
    } catch (err) {
      console.error(err);
      if (announce) setStatus(`Actualisation impossible : ${err.message}. Les dernières prévisions restent affichées.`, 'error');
      else throw err;
      return false;
    } finally {
      refreshInProgress = false;
      refreshBtn.disabled = false;
    }
  }

  // ------------------------------------------------------------------ rendu météo
  function renderSummary(a, rows = []) {
    const t = a.track, start = a.start, speed = a.speed;
    const end = new Date(start.getTime() + t.distance / speed * 3600000);
    const totalMin = Math.round((end - start) / 60000);
    const dur = `${Math.floor(totalMin / 60)} h ${String(totalMin % 60).padStart(2, '0')}`; // plus de « 1 h 60 »
    const alerts = [];
    if (rows.length) {
      const maxRain = Math.max(...rows.map(r => r.rain ?? 0));
      const maxGust = Math.max(...rows.map(r => r.gust ?? 0));
      const temps = rows.map(r => r.temp).filter(Number.isFinite);
      const headwindShare = rows.filter(r => r.wind[1] === 'wind-bad').length / rows.length;
      if (maxRain >= 50) alerts.push(`🌧️ Pluie probable (jusqu’à ${fmt(maxRain)} %)`);
      if (maxGust >= 50) alerts.push(`💨 Rafales jusqu’à ${fmt(maxGust)} km/h`);
      if (temps.length && Math.max(...temps) >= 30) alerts.push(`🥵 Chaleur : ${fmt(Math.max(...temps))} °C, prévoyez de l’eau`);
      if (temps.length && Math.min(...temps) <= 3) alerts.push(`🥶 Froid : ${fmt(Math.min(...temps))} °C`);
      if (headwindShare >= 0.4) alerts.push('🌬️ Vent de face sur une bonne partie du parcours');
      const sunset = rows[rows.length - 1].sunset, sunrise = rows[0].sunrise;
      if (sunset && end > sunset) alerts.push(`🔦 Arrivée après le coucher du soleil (${fmtTime(sunset)}) : éclairage obligatoire`);
      if (sunrise && start < sunrise) alerts.push(`🔦 Départ avant le lever du soleil (${fmtTime(sunrise)})`);
      if (!alerts.length) alerts.push('✓ Pas de point de vigilance particulier');
    }
    $('summaryBox').innerHTML = `
      <div class="route-summary-top">
        <div>
          <span class="eyebrow">VOTRE PARCOURS</span>
          <h2>${escapeHtml(t.name || 'Résumé de l’itinéraire')}</h2>
          <p class="route-date">📅 ${start.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })} · départ ${fmtTime(start)}</p>
        </div>
        <div class="route-distance"><strong>${fmt(t.distance, 1)}</strong><span>km</span></div>
      </div>
      <div class="route-stats-grid">
        <div class="route-stat"><small>Dénivelé +</small><b>${Number.isFinite(t.max) ? `${fmt(t.gain)} m` : '—'}</b></div>
        <div class="route-stat"><small>Durée estimée</small><b>${dur}</b></div>
        <div class="route-stat"><small>Allure</small><b>${fmt(speed, 1)} km/h</b></div>
        <div class="route-stat"><small>Arrivée</small><b>${fmtTime(end)}</b></div>
      </div>
      ${alerts.length ? `<div class="weather-alerts">${alerts.map(x => `<span class="alert-chip ${x.startsWith('✓') ? 'ok' : ''}">${escapeHtml(x)}</span>`).join('')}</div>` : ''}`;
    $('summaryBox').hidden = false;
    $('weatherEmpty').hidden = true;
  }

  function renderProfile(t, rows, interval) {
    const pts = samplePoints(t.points, 240), eles = pts.map(p => p.ele).filter(Number.isFinite);
    if (eles.length < 2) { $('profileWrap').hidden = true; return; }
    const min = Math.min(...eles), max = Math.max(...eles), range = Math.max(20, max - min);
    const left = 52, right = 684, top = 34, bottom = 196;
    const x = km => left + km / t.distance * (right - left);
    const y = e => bottom - (e - min) / range * (bottom - top);
    let path = '', started = false;
    pts.forEach(p => { if (!Number.isFinite(p.ele)) return; path += (started ? ' L ' : 'M ') + x(p.km).toFixed(1) + ' ' + y(p.ele).toFixed(1); started = true; });
    const area = `${path} L ${right} ${bottom} L ${left} ${bottom} Z`;
    const step = Math.max(1, Math.ceil(rows.length / 12));
    const markers = rows.filter((r, i) => i % step === 0 || i === rows.length - 1).map(r => {
      const p = pointAtDistance(t.points, r.km), yy = Number.isFinite(p.ele) ? y(p.ele) : bottom;
      return `<g><line x1="${x(r.km)}" y1="${yy}" x2="${x(r.km)}" y2="${bottom}" stroke="#8aa8c8" stroke-width="1" stroke-dasharray="3 4"/><text x="${x(r.km)}" y="${Math.max(22, yy - 10)}" text-anchor="middle" class="profile-weather-icon">${weatherIcon(r.code)}</text></g>`;
    }).join('');
    const kmTicks = [0.25, 0.5, 0.75].map(f => `<text x="${x(t.distance * f)}" y="226" text-anchor="middle">${fmt(t.distance * f, 0)}</text>`).join('');
    $('elevationSvg').innerHTML = `<defs><linearGradient id="area" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#2f8cff" stop-opacity=".45"/><stop offset="1" stop-color="#2f8cff" stop-opacity=".03"/></linearGradient></defs>
      <line x1="${left}" y1="${top}" x2="${right}" y2="${top}" class="chart-grid"/><line x1="${left}" y1="${(top + bottom) / 2}" x2="${right}" y2="${(top + bottom) / 2}" class="chart-grid"/><line x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}" class="chart-grid"/>
      <path d="${area}" fill="url(#area)"/><path d="${path}" fill="none" stroke="#1769e0" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>${markers}
      <text x="${left - 6}" y="${top + 4}" text-anchor="end">${fmt(max)} m</text><text x="${left - 6}" y="${bottom + 4}" text-anchor="end">${fmt(min)} m</text>
      <text x="${left}" y="226">0 km</text>${kmTicks}<text x="${right}" y="226" text-anchor="end">${fmt(t.distance, 1)} km</text>
      <line id="profileCursor" class="profile-cursor" x1="0" x2="0" y1="${top - 10}" y2="${bottom}" visibility="hidden"/>`;
    $('profileMeta').textContent = `Météo tous les ${fmt(interval)} km · ${rows.length} relevés`;
    $('profileWrap').hidden = false;

    const svg = $('elevationSvg'), tip = $('profileTip'), cursor = $('profileCursor');
    const kmFromEvent = (ev) => {
      const rect = svg.getBoundingClientRect();
      const vx = (ev.clientX - rect.left) / rect.width * 700;
      return Math.min(t.distance, Math.max(0, (vx - left) / (right - left) * t.distance));
    };
    svg.onpointermove = (ev) => {
      const km = kmFromEvent(ev), p = pointAtDistance(t.points, km), rect = svg.getBoundingClientRect();
      const row = lastRows.reduce((b, r) => (Math.abs(r.km - km) < Math.abs(b.km - km) ? r : b), lastRows[0] || { km: 0 });
      cursor.setAttribute('x1', x(km)); cursor.setAttribute('x2', x(km)); cursor.setAttribute('visibility', 'visible');
      tip.hidden = false;
      tip.style.left = `${Math.min(rect.width - 70, Math.max(70, (x(km) / 700) * rect.width))}px`;
      tip.textContent = `km ${fmt(km, 1)} · ${fmt(p.ele)} m${row?.code !== undefined ? ` · ${weatherIcon(row.code)} ${fmt(row.temp)}°` : ''}`;
      moveKmCursor(p);
    };
    svg.onpointerleave = () => { tip.hidden = true; cursor.setAttribute('visibility', 'hidden'); };
    svg.onclick = (ev) => focusMapAtKm(kmFromEvent(ev));
  }

  function renderResults(rows, interval) {
    $('resultsTitle').textContent = `Prévisions tous les ${fmt(interval)} km`;
    $('resultsBox').innerHTML = `<div class="forecast-list">${rows.map((r, i) => `
      <button type="button" class="forecast-row" data-row="${i}" aria-label="Voir le kilomètre ${fmt(r.km, 1)} sur la carte">
        <span class="f-km">${fmt(r.km, r.km < 10 ? 1 : 0)} km<small>${fmtTime(r.time)}</small></span>
        <span class="f-icon" aria-hidden="true">${weatherIcon(r.code)}</span>
        <span class="f-main"><b>${fmt(r.temp)} °C</b> <small>${weatherLabel(r.code)} · ressenti ${fmt(r.feels)}°</small></span>
        <span class="f-side"><span class="wind-pill ${r.wind[1]}">${r.wind[0]}</span><span>💨 ${fmt(r.windSpeed)} (raf. ${fmt(r.gust)}) km/h</span><span class="${(r.rain ?? 0) >= 50 ? 'rain-high' : ''}">🌧️ ${fmt(r.rain)} % · ${fmt(r.mm, 1)} mm</span></span>
      </button>`).join('')}</div>`;
    $('resultsBox').querySelectorAll('[data-row]').forEach(b => b.addEventListener('click', () => focusMapAtKm(rows[Number(b.dataset.row)].km)));
    $('resultsWrap').hidden = false;
  }

  // ------------------------------------------------------------------ carte
  const MAP_STYLES = {
    topo: () => L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxZoom: 17, subdomains: 'abc', attribution: '© OpenStreetMap · <a href="https://opentopomap.org">OpenTopoMap</a>' }),
    cycling: () => L.tileLayer('https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png', { maxZoom: 20, subdomains: 'abc', attribution: '© OpenStreetMap · <a href="https://www.cyclosm.org">CyclOSM</a>' }),
    standard: () => L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Tiles © Esri' }),
    satellite: () => L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Tiles © Esri, Maxar, Earthstar Geographics' }),
    ign: () => L.tileLayer('https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&TILEMATRIXSET=PM&FORMAT=image/png&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}', { maxZoom: 19, attribution: '© <a href="https://www.ign.fr/">IGN</a> — Géoplateforme' })
  };
  function setMapStyle(style) {
    if (!routeMap || !MAP_STYLES[style]) return;
    if (baseMapLayer) routeMap.removeLayer(baseMapLayer);
    baseMapLayer = MAP_STYLES[style]().addTo(routeMap);
    $('mapStyleSelect').value = style;
    try { localStorage.setItem('meteotrace-map-style', style); } catch (_e) {}
  }
  function initRouteMap() {
    if (routeMap) return true;
    if (!window.L) {
      $('routeMap').innerHTML = '<p class="map-error">La bibliothèque cartographique n’a pas pu être chargée.</p>';
      return false;
    }
    routeMap = L.map('routeMap', { zoomControl: true, attributionControl: true, tap: true });
    routeMap.createPane('gpxRoutePane').style.zIndex = 450;
    routeMap.getPane('gpxRoutePane').style.pointerEvents = 'none';
    routeMap.createPane('weatherMarkersPane').style.zIndex = 640;
    routeLayer = L.layerGroup().addTo(routeMap);
    weatherLayer = L.layerGroup().addTo(routeMap);
    poiLayer = L.layerGroup().addTo(routeMap);
    let style = 'topo';
    try { style = localStorage.getItem('meteotrace-map-style') || 'topo'; } catch (_e) {}
    setMapStyle(MAP_STYLES[style] ? style : 'topo');
    $('mapStyleSelect').addEventListener('change', e => setMapStyle(e.target.value));
    routeMap.setView(currentGpsPosition ? [currentGpsPosition.lat, currentGpsPosition.lon] : [43.18, -0.26], currentGpsPosition ? 14 : 10);
    L.control.scale({ imperial: false, position: 'bottomright' }).addTo(routeMap);
    return true;
  }

  function renderMap(t, rows, fitView) {
    if (!initRouteMap()) return;
    if (fitView) {
      routeLayer.clearLayers();
      const latlngs = t.points.map(p => [p.lat, p.lon]);
      const renderer = L.canvas({ pane: 'gpxRoutePane', padding: 0.5 });
      L.polyline(latlngs, { pane: 'gpxRoutePane', renderer, color: '#ffffff', weight: 10, opacity: .95, interactive: false }).addTo(routeLayer);
      const line = L.polyline(latlngs, { pane: 'gpxRoutePane', renderer, color: '#006fe6', weight: 5, opacity: 1, interactive: false }).addTo(routeLayer);
      const s = t.points[0], e = t.points[t.points.length - 1];
      const pin = (cls, txt) => L.divIcon({ className: '', html: `<span class="route-pin ${cls}">${txt}</span>`, iconSize: [30, 30], iconAnchor: [15, 15] });
      L.marker([s.lat, s.lon], { icon: pin('start-pin', 'D') }).bindPopup('<strong>Départ</strong>').addTo(routeLayer);
      L.marker([e.lat, e.lon], { icon: pin('finish-pin', 'A') }).bindPopup(`<strong>Arrivée</strong><br>${fmt(t.distance, 1)} km`).addTo(routeLayer);
      routeBounds = line.getBounds();
      if (currentView === 'map') routeMap.fitBounds(routeBounds, { padding: [30, 30], maxZoom: 14 });
      else pendingFit = true;
    }
    weatherLayer.clearLayers();
    mapMarkersByKm.clear();
    rows.forEach(r => {
      const icon = L.divIcon({ className: '', html: `<span class="weather-pin">${weatherIcon(r.code)}</span>`, iconSize: [34, 34], iconAnchor: [17, 17] });
      const m = L.marker([r.lat, r.lon], { icon, pane: 'weatherMarkersPane' })
        .bindPopup(`<div class="map-popup"><strong>km ${fmt(r.km, 1)} · ${fmtTime(r.time)}</strong><br>${weatherIcon(r.code)} ${weatherLabel(r.code)} · <b>${fmt(r.temp)} °C</b><br>🌧️ ${fmt(r.rain)} % · 💨 ${fmt(r.windSpeed)} km/h (raf. ${fmt(r.gust)})<br>${r.wind[0]}</div>`)
        .addTo(weatherLayer);
      mapMarkersByKm.set(r.km, m);
    });
  }

  function moveKmCursor(p) {
    if (!routeMap || !p) return;
    if (!kmCursorMarker) {
      kmCursorMarker = L.marker([p.lat, p.lon], { icon: L.divIcon({ className: '', html: '<span class="km-cursor"></span>', iconSize: [16, 16], iconAnchor: [8, 8] }), interactive: false, zIndexOffset: 1500 }).addTo(routeMap);
    } else kmCursorMarker.setLatLng([p.lat, p.lon]);
  }
  function focusMapAtKm(km) {
    if (!track) return;
    showView('map');
    const p = pointAtDistance(track.points, km);
    setTimeout(() => {
      routeMap.setView([p.lat, p.lon], Math.max(routeMap.getZoom(), 13));
      pendingFit = false;
      moveKmCursor(p);
      let best = null, d = Infinity;
      for (const [k, m] of mapMarkersByKm) if (Math.abs(k - km) < d) { d = Math.abs(k - km); best = m; }
      if (best && d < 0.6) best.openPopup();
    }, 120);
  }

  $('fitRouteBtn').addEventListener('click', () => {
    if (routeMap && routeBounds) routeMap.fitBounds(routeBounds, { padding: [30, 30], maxZoom: 14 });
    else setStatus('Aucun parcours chargé.', 'info');
  });
  $('locateBtn').addEventListener('click', () => {
    if (currentGpsPosition && routeMap) { routeMap.setView([currentGpsPosition.lat, currentGpsPosition.lon], Math.max(routeMap.getZoom(), 15)); return; }
    if (!navigator.geolocation) { setStatus('Géolocalisation non disponible.', 'error'); return; }
    setStatus('Recherche de votre position…', 'info');
    navigator.geolocation.getCurrentPosition(pos => {
      gpsFix(pos, true);
      routeMap?.setView([pos.coords.latitude, pos.coords.longitude], 15);
      setStatus('Position trouvée.', 'success');
    }, err => setStatus(gpsErrorText(err), 'error'), { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
  });
  const mapShell = $('mapWrap');
  async function setMapFullscreen(on) {
    mapShell.classList.toggle('is-fullscreen', on);
    $('mapFullscreenBtn').classList.toggle('is-on', on);
    $('mapFullscreenBtn').setAttribute('aria-pressed', String(on));
    try {
      if (on && !document.fullscreenElement && mapShell.requestFullscreen) await mapShell.requestFullscreen({ navigationUI: 'hide' });
      if (!on && document.fullscreenElement) await document.exitFullscreen();
    } catch (_e) {}
    setTimeout(() => routeMap?.invalidateSize({ pan: false }), 200);
  }
  $('mapFullscreenBtn').addEventListener('click', () => setMapFullscreen(!mapShell.classList.contains('is-fullscreen')));
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && mapShell.classList.contains('is-fullscreen')) setMapFullscreen(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && mapShell.classList.contains('is-fullscreen')) setMapFullscreen(false); });

  // ------------------------------------------------------------------ points d'intérêt (OpenStreetMap / Overpass)
  const yes = v => v === 'yes' || v === 'treated';
  const POI = {
    water: { label: 'Point d’eau', icon: '💧', test: t => ['drinking_water', 'water_point'].includes(t.amenity) || t.waterway === 'water_point' || ['water_tap', 'water_well'].includes(t.man_made) || t.natural === 'spring' || (t.amenity === 'fountain' && !!t.drinking_water) },
    food: { label: 'Ravitaillement', icon: '🥖', test: t => ['bakery', 'pastry', 'supermarket', 'convenience', 'greengrocer', 'butcher', 'deli', 'general', 'farm'].includes(t.shop) },
    restaurant: { label: 'Café / restaurant', icon: '🍽️', test: t => ['restaurant', 'cafe', 'fast_food', 'pub', 'bar', 'ice_cream'].includes(t.amenity) },
    toilets: { label: 'Toilettes', icon: '🚻', test: t => t.amenity === 'toilets' },
    repair: { label: 'Vélo (atelier / magasin)', icon: '🔧', test: t => t.amenity === 'bicycle_repair_station' || t.shop === 'bicycle' },
    lodging: { label: 'Hébergement', icon: '🛏️', test: t => ['hotel', 'guest_house', 'hostel', 'motel', 'chalet', 'alpine_hut', 'wilderness_hut'].includes(t.tourism) },
    camping: { label: 'Camping', icon: '⛺', test: t => ['camp_site', 'caravan_site'].includes(t.tourism) },
    emergency: { label: 'Santé / urgences', icon: '🚑', test: t => ['hospital', 'clinic', 'doctors', 'pharmacy'].includes(t.amenity) || t.emergency === 'defibrillator' },
    transport: { label: 'Gare', icon: '🚉', test: t => ['station', 'halt'].includes(t.railway) || t.amenity === 'bus_station' }
  };
  const POI_ORDER = ['water', 'repair', 'toilets', 'food', 'restaurant', 'emergency', 'camping', 'lodging', 'transport'];
  // Une clause par clé OSM (et non plus une requête par catégorie) : 1 seule requête Overpass.
  const POI_CLAUSES = {
    water: [['amenity', 'drinking_water|water_point|fountain'], ['waterway', 'water_point'], ['man_made', 'water_tap|water_well'], ['natural', 'spring'], ['drinking_water', 'yes|treated']],
    food: [['shop', 'bakery|pastry|supermarket|convenience|greengrocer|butcher|deli|general|farm']],
    restaurant: [['amenity', 'restaurant|cafe|fast_food|pub|bar|ice_cream']],
    toilets: [['amenity', 'toilets']],
    repair: [['amenity', 'bicycle_repair_station'], ['shop', 'bicycle']],
    lodging: [['tourism', 'hotel|guest_house|hostel|motel|chalet|alpine_hut|wilderness_hut']],
    camping: [['tourism', 'camp_site|caravan_site']],
    emergency: [['amenity', 'hospital|clinic|doctors|pharmacy'], ['emergency', 'defibrillator']],
    transport: [['railway', 'station|halt'], ['amenity', 'bus_station']]
  };
  function buildFilters(categories) {
    const byKey = new Map();
    categories.forEach(c => (POI_CLAUSES[c] || []).forEach(([k, v]) => {
      if (!byKey.has(k)) byKey.set(k, new Set());
      v.split('|').forEach(x => byKey.get(k).add(x));
    }));
    return [...byKey].map(([k, vals]) => `["${k}"~"^(${[...vals].join('|')})$"]`);
  }
  function classify(tags, selected) {
    if (['private', 'no'].includes(tags.access)) return null;
    for (const c of POI_ORDER) if (selected.has(c) && POI[c].test(tags)) {
      if (c === 'water' && tags.amenity === 'fountain' && !yes(tags.drinking_water)) return null; // fontaine décorative
      return c;
    }
    if (selected.has('water') && yes(tags.drinking_water)) return 'water'; // ex. cimetière, toilettes avec eau potable
    return null;
  }
  function waterStatus(tags) {
    if (tags.drinking_water === 'no' || tags['drinking_water:legal'] === 'no') return 'no';
    if (['drinking_water', 'water_point'].includes(tags.amenity) || tags.waterway === 'water_point' || yes(tags.drinking_water)) return 'confirmed';
    return 'unknown';
  }
  const WATER_TEXT = { confirmed: '<span class="potable-yes">Potable (indiqué OSM)</span>', unknown: 'Potabilité non renseignée', no: '<span class="potable-no">Non potable</span>' };

  // Serveurs Overpass publics. Plusieurs sont régulièrement en panne et renvoient alors une page
  // HTML/XML (« runtime error… ») au lieu de JSON, parfois avec un code 200 : c'était l'erreur
  // « Unexpected token < … is not valid JSON ». On lit donc le texte, on reconnaît ces pages,
  // et on interroge les serveurs en cascade rapide (un nouveau toutes les 4 s) : le premier
  // qui renvoie un JSON valide gagne.
  // Ordre vérifié le 13/12/2026 : mail.ru (et son miroir vk.com) répond vite et accepte les appels
  // depuis une page web ; overpass-api.de déconseille désormais l'usage par des applications.
  const OVERPASS = [
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://maps.vk.com/osm/tools/overpass/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.openstreetmap.fr/api/interpreter'
  ];
  let overpassOrder = OVERPASS.slice();
  try {
    const best = localStorage.getItem('meteotrace-overpass2');
    if (best && OVERPASS.includes(best)) overpassOrder = [best, ...OVERPASS.filter(u => u !== best)];
  } catch (_e) {}
  const poiCache = new Map();
  const shortHost = (u) => new URL(u).hostname.replace(/^(www|overpass|maps)\./, '');

  async function overpassOne(endpoint, query, signal) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: 'data=' + encodeURIComponent(query),
      signal
    });
    const text = await res.text();
    if (res.status === 429) throw Error('saturé');
    if (res.status === 504) throw Error('délai dépassé');
    let data = null;
    try { data = JSON.parse(text); } catch (_e) {}
    if (!data) {
      const msg = (text.match(/runtime error[^<\n]*/i) || text.match(/Error<\/strong>:?\s*([^<\n]*)/i) || [])[0];
      throw Error(msg ? 'serveur en panne' : `réponse non JSON (HTTP ${res.status})`);
    }
    if (!Array.isArray(data.elements)) throw Error('réponse invalide');
    if (data.remark && /runtime error|timed out|out of memory/i.test(data.remark) && !data.elements.length) throw Error('requête interrompue');
    return data;
  }

  function overpass(query) {
    if (poiCache.has(query)) return Promise.resolve(poiCache.get(query));
    const order = overpassOrder.slice();
    return new Promise((resolve, reject) => {
      const ctrls = [], errors = [], timers = [];
      let finished = false, failed = 0, next = 0;
      const stop = () => { finished = true; timers.forEach(clearTimeout); ctrls.forEach(c => { try { c.abort(); } catch (_e) {} }); };
      const launchNext = () => {
        if (finished || next >= order.length) return;
        const url = order[next++], ctrl = new AbortController();
        ctrls.push(ctrl);
        const kill = setTimeout(() => ctrl.abort(), 30000);
        timers.push(kill, setTimeout(launchNext, 6000)); // serveur lent : on tente le suivant en parallèle
        overpassOne(url, query, ctrl.signal).then(data => {
          if (finished) return;
          stop();
          try { localStorage.setItem('meteotrace-overpass2', url); } catch (_e) {}
          overpassOrder = [url, ...OVERPASS.filter(u => u !== url)];
          poiCache.set(query, data);
          resolve(data);
        }).catch(err => {
          if (finished) return;
          errors.push(`${shortHost(url)} : ${err.name === 'AbortError' ? 'délai dépassé' : /fetch|network/i.test(err.message) ? 'injoignable' : err.message}`);
          console.warn('Overpass', url, err);
          if (++failed >= order.length) { stop(); reject(Error(`aucun serveur OpenStreetMap n’a répondu (${errors.join(' ; ')})`)); }
          else launchNext(); // échec franc : on passe tout de suite au suivant
        });
      };
      launchNext();
    });
  }

  let poiItems = [], lastSearch = null, searching = false, autoSearchTimer = null;
  const poiStatus = $('poiStatus');
  const selectedCategories = () => [...document.querySelectorAll('#poiFilters input:checked')].map(x => x.value);

  function getPoiReference() {
    if (track) return { mode: 'route' };
    if (currentGpsPosition) return { mode: 'gps', lat: currentGpsPosition.lat, lon: currentGpsPosition.lon };
    if (routeMap) return { mode: 'map' };
    return null;
  }

  async function searchPois() {
    if (searching) return;
    const radius = Number($('poiRadius').value) || 1000;
    const cats = selectedCategories();
    const ref = getPoiReference();
    if (!cats.length) { poiStatus.textContent = 'Cochez au moins une catégorie.'; return; }
    if (!ref) { poiStatus.textContent = 'Importez un GPX ou activez le GPS.'; return; }
    initRouteMap();
    const filters = buildFilters(cats);
    const areas = [];
    if (ref.mode === 'route') {
      // Le parcours est découpé en tronçons d'environ 8 km ; chaque tronçon devient un petit
      // rectangle (+ rayon). Les requêtes par rectangle sont très rapides pour Overpass, alors que
      // le filtre « around » sur une ligne faisait expirer les serveurs. Le tri fin (distance
      // réelle au tracé) est fait ensuite dans l'application.
      const padLat = radius / 110574, padLon = radius / (111320 * Math.cos(track.points[0].lat * Math.PI / 180));
      let box = null, startKm = 0;
      const flush = () => { if (box) areas.push(`${(box.s - padLat).toFixed(5)},${(box.w - padLon).toFixed(5)},${(box.n + padLat).toFixed(5)},${(box.e + padLon).toFixed(5)}`); };
      for (const p of track.points) {
        if (!box) { box = { s: p.lat, n: p.lat, w: p.lon, e: p.lon }; startKm = p.km; }
        box.s = Math.min(box.s, p.lat); box.n = Math.max(box.n, p.lat); box.w = Math.min(box.w, p.lon); box.e = Math.max(box.e, p.lon);
        if (p.km - startKm >= 8) { flush(); box = { s: p.lat, n: p.lat, w: p.lon, e: p.lon }; startKm = p.km; }
      }
      flush();
    } else if (ref.mode !== 'gps') {
      if (routeMap.getZoom() < 12) { poiStatus.textContent = 'Zoomez davantage sur la carte (ou chargez un GPX) pour lancer la recherche.'; return; }
    }
    searching = true;
    $('poiSearchBtn').disabled = true;
    const selected = new Set(cats), seen = new Set(), found = [];
    let failedParts = 0, lastPartErr = null;
    try {
      const queries = ref.mode === 'map'
        ? (() => { const b = routeMap.getBounds(); const bb = `${b.getSouth()},${b.getWest()},${b.getNorth()},${b.getEast()}`; return [filters.map(f => `nwr${f}(${bb});`).join('')]; })()
        : ref.mode === 'gps'
          ? [filters.map(f => `nwr${f}(around:${radius},${ref.lat.toFixed(5)},${ref.lon.toFixed(5)});`).join('')]
          : (() => { const out = []; for (let i = 0; i < areas.length; i += 8) out.push(areas.slice(i, i + 8).map(bb => filters.map(f => `nwr${f}(${bb});`).join('')).join('')); return out; })();
      for (let q = 0; q < queries.length; q++) {
        poiStatus.textContent = queries.length > 1 ? `Recherche le long du parcours… ${q + 1}/${queries.length}` : 'Recherche OpenStreetMap…';
        let data;
        try { data = await overpass(`[out:json][timeout:25];(${queries[q]});out center tags qt;`); }
        catch (err) { failedParts++; lastPartErr = err; continue; } // on garde les tronçons déjà trouvés
        for (const el of data.elements) {
          const tags = el.tags || {}, cat = classify(tags, selected);
          if (!cat) continue;
          const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
          if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
          const key = `${el.type}${el.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          let dist = 0, km = null;
          if (ref.mode === 'route') { const loc = routeIdx.locate(lat, lon); dist = loc.dist; km = loc.km; if (dist > radius * 1.05) continue; }
          else if (ref.mode === 'gps') dist = haversine({ lat, lon }, ref) * 1000;
          found.push({ id: key, osmType: el.type, osmId: el.id, lat, lon, category: cat, dist, km, tags, water: cat === 'water' ? waterStatus(tags) : null });
        }
      }
      if (failedParts && failedParts === queries.length) throw lastPartErr;
      poiItems = found.sort((a, b) => (a.km ?? 0) - (b.km ?? 0) || a.dist - b.dist);
      lastSearch = { categories: new Set(cats), radius, mode: ref.mode };
      renderPois();
      const where = ref.mode === 'route' ? `à moins de ${fmtDist(radius)} du parcours` : ref.mode === 'gps' ? `à moins de ${fmtDist(radius)} de vous` : 'dans la zone affichée';
      poiStatus.textContent = poiItems.length ? `${poiItems.length} lieu(x) ${where}` : `Aucun lieu trouvé ${where}. Essayez un rayon plus grand.`;
      if (failedParts) poiStatus.textContent += ` · ${failedParts} tronçon(s) sur ${queries.length} non chargé(s), relancez la recherche pour compléter.`;
      $('poiSheet').classList.add('is-open');
      $('sheetHandle').setAttribute('aria-expanded', 'true');
      updateNextWater();
    } catch (err) {
      console.error(err);
      poiStatus.textContent = `Recherche impossible : ${err.message}. Réessayez dans un instant.`;
    } finally {
      searching = false;
      $('poiSearchBtn').disabled = false;
    }
  }

  function waterAllowed(x) {
    if (x.category !== 'water') return true;
    const f = $('waterFilter').value;
    return f === 'all' || f === x.water;
  }
  function visiblePois() {
    const cats = new Set(selectedCategories());
    return poiItems.filter(x => cats.has(x.category) && waterAllowed(x));
  }
  function poiTitle(x) {
    const n = x.tags.name || x.tags['name:fr'];
    if (n) return n;
    if (x.category === 'water' && !POI.water.test(x.tags)) return `Eau potable${x.tags.amenity === 'toilets' ? ' (toilettes)' : x.tags.amenity === 'grave_yard' || x.tags.landuse === 'cemetery' ? ' (cimetière)' : ''}`;
    return POI[x.category].label;
  }
  function poiDetail(x, html = true) {
    const bits = [];
    if (x.km !== null) bits.push(`<span class="poi-km">km ${fmt(x.km, 1)}</span>`);
    bits.push(x.km !== null ? `${fmtDist(x.dist)} du tracé` : x.dist ? `à ${fmtDist(x.dist)}` : '');
    if (x.category === 'water') bits.push(WATER_TEXT[x.water]);
    else if (yes(x.tags.drinking_water)) bits.push('<span class="potable-yes">💧 eau potable</span>');
    if (x.tags.opening_hours) bits.push(`🕒 ${escapeHtml(x.tags.opening_hours)}`);
    if (x.tags.seasonal && x.tags.seasonal !== 'no') bits.push('saisonnier');
    return bits.filter(Boolean).join(' · ');
  }
  function renderPois() {
    if (!poiLayer) return;
    poiLayer.clearLayers();
    const list = visiblePois();
    list.slice(0, 800).forEach(x => {
      const cls = x.category === 'water' ? `water-${x.water}` : '';
      const marker = L.marker([x.lat, x.lon], {
        icon: L.divIcon({ className: '', html: `<span class="poi-marker ${cls}"><i>${POI[x.category].icon}</i></span>`, iconSize: [30, 30], iconAnchor: [15, 30], popupAnchor: [0, -28] }),
        zIndexOffset: x.category === 'water' ? 800 : 600, title: poiTitle(x)
      }).bindPopup(`<div class="map-popup"><strong>${POI[x.category].icon} ${escapeHtml(poiTitle(x))}</strong><br>${escapeHtml(POI[x.category].label)}<br>${poiDetail(x)}<br><a href="https://www.openstreetmap.org/${x.osmType}/${x.osmId}" target="_blank" rel="noopener">Fiche OpenStreetMap</a></div>`);
      marker._poiId = x.id;
      marker.addTo(poiLayer);
    });
    const box = $('poiResults');
    if (!list.length) { box.innerHTML = poiItems.length ? '<p class="poi-empty">Aucun résultat avec ces filtres.</p>' : ''; return; }
    box.innerHTML = list.slice(0, 200).map(x => `
      <article class="poi-result">
        <span class="poi-result-icon" aria-hidden="true">${POI[x.category].icon}</span>
        <div><strong>${escapeHtml(poiTitle(x))}</strong><small>${poiDetail(x)}</small></div>
        <button type="button" data-poi="${x.id}">Voir</button>
      </article>`).join('') + (list.length > 200 ? `<p class="poi-empty">… et ${list.length - 200} autres sur la carte.</p>` : '');
    box.querySelectorAll('[data-poi]').forEach(b => b.addEventListener('click', () => {
      const x = list.find(i => i.id === b.dataset.poi);
      if (!x) return;
      routeMap.setView([x.lat, x.lon], Math.max(routeMap.getZoom(), 16));
      poiLayer.eachLayer(m => { if (m._poiId === x.id) m.openPopup(); });
      if (window.matchMedia('(max-width: 899px)').matches) { $('poiSheet').classList.remove('is-open'); $('sheetHandle').setAttribute('aria-expanded', 'false'); }
    }));
  }

  $('poiSearchBtn').addEventListener('click', searchPois);
  $('waterFilter').addEventListener('change', renderPois);
  $('poiRadius').addEventListener('change', () => { if (lastSearch) searchPois(); });
  document.querySelectorAll('#poiFilters input').forEach(input => input.addEventListener('change', () => {
    renderPois();
    // On ne relance une recherche que si la catégorie cochée n'a pas encore été téléchargée.
    if (input.checked && lastSearch && !lastSearch.categories.has(input.value)) {
      clearTimeout(autoSearchTimer);
      autoSearchTimer = setTimeout(searchPois, 700);
    }
  }));
  $('sheetHandle').addEventListener('click', () => {
    const open = $('poiSheet').classList.toggle('is-open');
    $('sheetHandle').setAttribute('aria-expanded', String(open));
  });

  // ------------------------------------------------------------------ calcul principal
  function updateRefreshLabel() {
    $('lastRefreshLabel').textContent = lastRefreshAt ? `Mise à jour ${fmtTime(new Date(lastRefreshAt))}` : 'Dernière mise à jour : —';
  }
  function startAutoRefresh() {
    clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (document.visibilityState === 'visible' && lastAnalysis && !refreshInProgress) fetchRouteWeather(lastAnalysis, true);
    }, REFRESH_INTERVAL_MS);
  }
  $('refreshNowBtn').addEventListener('click', () => { if (lastAnalysis) fetchRouteWeather(lastAnalysis, true); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && lastAnalysis && Date.now() - lastRefreshAt >= REFRESH_INTERVAL_MS && !refreshInProgress) fetchRouteWeather(lastAnalysis, true);
  });

  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (!selectedFile) { setStatus('Choisissez d’abord un fichier GPX.', 'error'); return; }
    const speed = speedSelect.value === 'custom' ? Number($('customSpeedInput').value) : Number(speedSelect.value);
    if (!Number.isFinite(speed) || speed <= 0 || speed > 60) { setStatus('La vitesse doit être comprise entre 1 et 60 km/h.', 'error'); return; }
    const date = $('dateInput').value, time = $('timeInput').value;
    if (!date || !time) { setStatus('Renseignez la date et l’heure de départ.', 'error'); return; }
    const start = new Date(`${date}T${time}:00`);
    if (Number.isNaN(start.getTime())) { setStatus('Date ou heure invalide.', 'error'); return; }
    const days = Math.round((new Date(`${date}T12:00:00`) - new Date(`${isoDay(new Date())}T12:00:00`)) / 86400000);
    if (days < 0 || days > 15) { setStatus('Choisissez une date entre aujourd’hui et dans 15 jours (limite des prévisions horaires).', 'error'); return; }

    const btn = $('submitBtn');
    btn.disabled = true;
    btn.textContent = 'Calcul en cours…';
    try {
      track = parseGPX(selectedFile.text);
      if (!track.name) track.name = selectedFile.name.replace(/\.gpx$/i, '');
      routeIdx = buildRouteIndex(track.points);
      poiItems = []; lastSearch = null; poiLayer?.clearLayers(); $('poiResults').innerHTML = '';
      poiStatus.textContent = 'Choisissez des catégories puis lancez la recherche.';
      lastAnalysis = { track, speed, start, date };
      lastRefreshAt = 0;
      renderSummary(lastAnalysis);
      renderMap(track, [], true);
      showView('weather');
      setStatus('Trace chargée. Calcul des prévisions…', 'info', true);
      try {
        await fetchRouteWeather(lastAnalysis, false);
        startAutoRefresh();
        setStatus(`Analyse terminée : ${fmt(track.distance, 1)} km. Prévisions Open-Meteo, actualisées toutes les 15 min.`, 'success');
      } catch (err) {
        setStatus(`La trace est affichée, mais la météo est indisponible (${err.message}). Réessayez avec « Actualiser ».`, 'error');
        $('weatherRefreshPanel').hidden = false;
      }
    } catch (err) {
      console.error(err);
      setStatus(err.message || 'Une erreur inattendue est survenue.', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Calculer la météo du parcours';
    }
  });

  // ------------------------------------------------------------------ installation (PWA)
  // La 2.0 n'écoutait jamais « beforeinstallprompt » : le bouton Installer restait caché.
  let deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredPrompt = e; $('installBtn').hidden = false; });
  $('installBtn').addEventListener('click', async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    $('installBtn').hidden = true;
  });
  // iPhone/iPad : pas de bouton Installer possible, on ouvre l'aide d'installation.
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone;
  if (isIOS && !standalone && $('installHelp')) $('installHelp').open = true;
  if ('serviceWorker' in navigator && location.protocol === 'https:' && !window.Capacitor) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // ------------------------------------------------------------------ suivi GPS
  let gpsWatchId = null, gpsPaused = false, gpsLastFix = null, gpsTotalMeters = 0, gpsMarker = null, gpsAccuracyCircle = null, gpsAlongKm = null;
  const gpsStart = $('gpsStartBtn'), gpsPause = $('gpsPauseBtn'), gpsStop = $('gpsStopBtn'), gpsMsg = $('gpsMessage');
  const gpsState = (label) => { $('gpsState').textContent = label; };
  function gpsErrorText(err) {
    return ({ 1: 'Autorisation de localisation refusée. Autorisez la position dans les réglages du téléphone.', 2: 'Position indisponible. Vérifiez que le GPS est activé.', 3: 'Délai de localisation dépassé.' })[err.code] || 'Erreur de géolocalisation.';
  }
  function updateNextWater() {
    const el = $('gpsNextWater');
    if (gpsAlongKm === null) { el.textContent = '—'; return; }
    const next = poiItems.filter(x => x.category === 'water' && x.km !== null && x.km > gpsAlongKm && x.water !== 'no').sort((a, b) => a.km - b.km)[0];
    el.textContent = next ? `dans ${fmt(next.km - gpsAlongKm, 1)} km` : (poiItems.length ? 'aucun' : 'lancez la recherche');
  }
  function gpsFix(pos, single = false) {
    const c = pos.coords, lat = c.latitude, lon = c.longitude;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    if (!single) {
      if (gpsLastFix) {
        const dt = (pos.timestamp - gpsLastFix.time) / 1000, step = haversine(gpsLastFix, { lat, lon }) * 1000;
        if (dt > 0 && dt < 120 && step < Math.max(250, dt * 55) && (c.accuracy ?? 0) < 50) gpsTotalMeters += step;
      }
      gpsLastFix = { lat, lon, time: pos.timestamp };
      gpsState('GPS actif');
      $('gpsSpeed').textContent = (Number.isFinite(c.speed) && c.speed >= 0 ? fmt(c.speed * 3.6, 1) : '—') + ' km/h';
      $('gpsDistance').textContent = fmt(gpsTotalMeters / 1000, 2) + ' km';
      $('gpsAltitude').textContent = Number.isFinite(c.altitude) ? fmt(c.altitude) + ' m' : '— m';
    }
    const first = !currentGpsPosition;
    currentGpsPosition = { lat, lon };
    if (initRouteMap()) {
      if (!gpsMarker) gpsMarker = L.marker([lat, lon], { icon: L.divIcon({ className: '', html: '<span class="gps-position-marker"></span>', iconSize: [20, 20], iconAnchor: [10, 10] }), zIndexOffset: 2000, interactive: false }).addTo(routeMap);
      else gpsMarker.setLatLng([lat, lon]);
      if (c.accuracy && c.accuracy < 500) {
        if (!gpsAccuracyCircle) gpsAccuracyCircle = L.circle([lat, lon], { radius: c.accuracy, color: '#0878f9', weight: 1, fillOpacity: .08, interactive: false }).addTo(routeMap);
        else gpsAccuracyCircle.setLatLng([lat, lon]).setRadius(c.accuracy);
      }
      if (first && !track) routeMap.setView([lat, lon], 14);
    }
    if (routeIdx) {
      const loc = routeIdx.locate(lat, lon);
      gpsAlongKm = loc.km;
      $('gpsDeviation').textContent = fmtDist(loc.dist);
      $('gpsAlong').textContent = `${fmt(loc.km, 1)} / ${fmt(track.distance, 0)} km`;
      if (!single) gpsMsg.textContent = loc.dist > 150 ? '⚠️ Vous êtes à plus de 150 m du tracé GPX.' : `Sur le tracé · précision ±${fmt(c.accuracy)} m`;
      updateNextWater();
    } else {
      $('gpsDeviation').textContent = 'Pas de GPX';
      if (!single) gpsMsg.textContent = `Position actualisée · précision ±${fmt(c.accuracy)} m`;
    }
  }
  function gpsError(err) { gpsMsg.textContent = gpsErrorText(err); gpsState('GPS indisponible'); }
  function stopGpsWatch() { if (gpsWatchId !== null) { navigator.geolocation.clearWatch(gpsWatchId); gpsWatchId = null; } }
  function watch() { gpsWatchId = navigator.geolocation.watchPosition(p => gpsFix(p), gpsError, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 }); }

  gpsStart.addEventListener('click', () => {
    if (!('geolocation' in navigator)) { gpsMsg.textContent = 'La géolocalisation n’est pas disponible sur cet appareil.'; return; }
    if (!window.isSecureContext) { gpsMsg.textContent = 'La géolocalisation exige une page en HTTPS.'; return; }
    stopGpsWatch();
    gpsPaused = false; gpsLastFix = null; gpsTotalMeters = 0;
    gpsStart.disabled = true; gpsPause.disabled = false; gpsStop.disabled = false;
    gpsPause.textContent = 'Ⅱ Pause';
    gpsState('Recherche…');
    gpsMsg.textContent = 'Recherche des satellites… Acceptez la demande d’autorisation.';
    watch();
  });
  gpsPause.addEventListener('click', () => {
    if (!gpsPaused) { stopGpsWatch(); gpsPaused = true; gpsPause.textContent = '▶ Reprendre'; gpsState('En pause'); gpsMsg.textContent = 'Suivi en pause.'; }
    else { gpsPaused = false; gpsLastFix = null; gpsPause.textContent = 'Ⅱ Pause'; gpsState('Recherche…'); watch(); }
  });
  gpsStop.addEventListener('click', () => {
    stopGpsWatch();
    gpsPaused = false;
    gpsStart.disabled = false; gpsPause.disabled = true; gpsStop.disabled = true;
    gpsPause.textContent = 'Ⅱ Pause';
    gpsState('GPS arrêté');
    gpsMsg.textContent = `Suivi arrêté. Distance de cette session : ${fmt(gpsTotalMeters / 1000, 2)} km.`;
  });
  window.addEventListener('pagehide', stopGpsWatch);

  // Ouvre l'onglet indiqué dans l'adresse (#map, #weather…)
  const initial = location.hash.replace('#', '');
  if (['prep', 'weather', 'map', 'gps'].includes(initial)) showView(initial);
})();
