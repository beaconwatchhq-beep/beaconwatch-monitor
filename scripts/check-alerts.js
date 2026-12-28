// BeaconWatch — background monitor.
// Runs every 15 min on a GitHub Actions schedule. Polls NWS/FIRMS/News,
// diffs against previously-seen events, and appends new matches to
// state/alerts-log.json (which feeds the dashboard). It does NOT send any
// email or SMS — outbound notifications are handled entirely by the digest
// worker (scripts/send-digest.js), so subscribers get one periodic report
// instead of a per-event blast.

const fs = require('fs');
const path = require('path');
const { classifyBuildingType, extractAlarmCount, extractDepartmentCount } = require('../lib/buildingType.js');
const usGeo = require('../lib/us-geo.js');

const STATE_PATH = path.join(__dirname, '..', 'state', 'seen-alerts.json');
const ALERTS_LOG_PATH = path.join(__dirname, '..', 'state', 'alerts-log.json');
const GEOCODE_CACHE_PATH = path.join(__dirname, '..', 'state', 'geocode-cache.json');

// Keep enough history for a monthly digest window (~30 days of activity).
const LOG_RETENTION = 1000;
const LOG_MAX_AGE_DAYS = 30;

// Nominatim's usage policy caps unauthenticated callers at 1 req/sec.
const GEOCODE_RATE_MS = 1000;

function loadJSON(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch { return fallback; }
}
function saveJSON(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data, null, 2));
}

function geometryCentroid(geometry) {
  if (!geometry || !geometry.coordinates) return null;
  const flatten = (coords, depth) => {
    if (depth === 0) return [coords];
    return coords.flatMap(c => flatten(c, depth - 1));
  };
  const depthMap = { Point: 0, MultiPoint: 1, LineString: 1, Polygon: 2, MultiPolygon: 3 };
  const depth = depthMap[geometry.type];
  if (depth === undefined) return null;
  const points = geometry.type === 'Point' ? [geometry.coordinates] : flatten(geometry.coordinates, depth);
  if (!points.length) return null;
  const lon = points.reduce((s, p) => s + p[0], 0) / points.length;
  const lat = points.reduce((s, p) => s + p[1], 0) / points.length;
  return { lat, lon };
}

async function fetchWeatherAlerts() {
  const res = await fetch('https://api.weather.gov/alerts/active', {
    headers: {
      Accept: 'application/geo+json',
      'User-Agent': 'beaconwatch (contact: beaconwatchhq@gmail.com)',
    },
  });
  if (!res.ok) throw new Error('NWS fetch failed: ' + res.status);
  const data = await res.json();

  const target = /(tornado|hurricane|flood|tropical|severe thunderstorm)/i;
  // Only "Warning"-tier products describe active, on-the-ground conditions.
  // Watches / Advisories / Statements / Outlooks are forecasts ("flooding is
  // possible"), not a loss worth chasing, so they never belong in a
  // large-loss *lead* feed — drop them even when flagged Severe. ("Flood
  // Watch" is the clearest case: a watch is a forecast, not a job.)
  const forecastProduct = /\b(watch|advisory|statement|outlook|synopsis)\b/i;
  return (data.features || [])
    .filter(f => target.test(f.properties.event || '')
      && !forecastProduct.test(f.properties.event || '')
      && (f.properties.severity === 'Extreme' || f.properties.severity === 'Severe'))
    .map(f => {
      const centroid = geometryCentroid(f.geometry);
      return {
        id: f.id,
        source: 'NWS',
        hazard: classifyHazard(f.properties.event),
        title: f.properties.event,
        area: f.properties.areaDesc || '',
        severity: f.properties.severity,
        headline: f.properties.headline || f.properties.event || '',
        link: f.properties['@id'] || '',
        lat: centroid ? centroid.lat : null,
        lon: centroid ? centroid.lon : null,
        geoPrecision: centroid ? 'polygon' : 'none',
      };
    });
}

function classifyHazard(event = '') {
  const e = event.toLowerCase();
  if (e.includes('tornado')) return 'tornado';
  if (e.includes('hurricane') || e.includes('tropical')) return 'hurricane';
  if (e.includes('flood')) return 'flood';
  if (e.includes('thunderstorm')) return 'hail';
  return 'other';
}

async function fetchFireAlerts() {
  const key = process.env.FIRMS_MAP_KEY;
  if (!key) {
    console.warn('[FIRMS] FIRMS_MAP_KEY is NOT set — the satellite fire source is DISABLED and '
      + 'contributes 0 events. Add the FIRMS_MAP_KEY repo secret (free MAP_KEY from '
      + 'https://firms.modaps.eosdis.nasa.gov/api/map_key/) to enable it.');
    return [];
  }
  const url = `https://firms.modaps.eosdis.nasa.gov/api/area/csv/${key}/VIIRS_SNPP_NRT/-125,24,-66,50/1`;
  const res = await fetch(url);
  if (!res.ok) {
    console.warn(`[FIRMS] API returned HTTP ${res.status} — no fire detections logged this run `
      + `(a 401/403 usually means an invalid or expired MAP_KEY).`);
    return [];
  }
  const csv = await res.text();
  const lines = csv.trim().split('\n');
  if (lines.length < 2) return [];
  const headers = lines[0].split(',');
  const latIdx = headers.indexOf('latitude');
  const lonIdx = headers.indexOf('longitude');
  const dateIdx = headers.indexOf('acq_date');
  const confIdx = headers.indexOf('confidence');

  return lines.slice(1)
    .map(line => line.split(','))
    .map(cols => ({
      lat: parseFloat(cols[latIdx]),
      lon: parseFloat(cols[lonIdx]),
      acq_date: cols[dateIdx],
      confidence: cols[confIdx],
    }))
    .filter(r => r.confidence === 'h' || r.confidence === 'high' || r.confidence === '100')
    .map(r => ({
      id: `fire_${r.lat}_${r.lon}_${r.acq_date}`,
      source: 'FIRMS',
      hazard: 'fire',
      title: 'High-confidence fire detection',
      area: `${r.lat.toFixed(3)}, ${r.lon.toFixed(3)}`,
      severity: 'Severe',
      headline: `Satellite fire detection near ${r.lat.toFixed(2)}, ${r.lon.toFixed(2)}`,
      link: '',
      lat: r.lat,
      lon: r.lon,
      geoPrecision: 'point',
    }));
}

function extractDollarAmount(text = '') {
  const match = text.match(/\$[\d,.]+\s?(million|billion|M|B)?/i);
  return match ? match[0] : null;
}

const US_STATES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA',
  'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
  'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT',
  'VA', 'WA', 'WV', 'WI', 'WY', 'DC',
]);

// Google News RSS titles are always "<headline> - <publisher>" — strip that
// suffix before hunting for a city/state, or a publisher name like
// "KTTC | Rochester, MN" gets mistaken for the story's location.
function stripPublisherSuffix(title = '') {
  const idx = title.lastIndexOf(' - ');
  return idx === -1 ? title : title.slice(0, idx);
}

// Finds a "City, ST" pair in headline text, e.g. "Fire destroys warehouse in
// Springfield, MO overnight" -> { city: 'Springfield', state: 'MO' }. The
// state-abbreviation check is what keeps this from firing on things like
// "Ready, Set..." — a bare capitalized-word-comma-two-letters match alone is
// far too loose against real headline data. The all-caps rejection stops a
// second state abbreviation from being misread as the city, e.g. "flooding
// in southeastern PA, NJ" would otherwise extract city:"PA".
function extractCityState(text = '') {
  const re = /\b([A-Z][a-zA-Z.'-]+(?:\s[A-Z][a-zA-Z.'-]+){0,3}),\s*([A-Z]{2})\b/g;
  let m;
  while ((m = re.exec(text))) {
    const city = m[1].trim();
    const state = m[2];
    if (!US_STATES.has(state)) continue;
    if (!/[a-z]/.test(city)) continue;
    return { city, state };
  }
  return null;
}

// Finds any US state named in text — a full state name or a 2-letter
// abbreviation — and returns its abbreviation. Used as the last geocoding
// fallback (state centroid) when no city can be resolved.
const STATE_ABBR_RE = /\b(AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)\b/;
function stateFromText(text = '') {
  const low = text.toLowerCase();
  for (const nm in usGeo.STATE_NAMES) { if (low.includes(nm)) return usGeo.STATE_NAMES[nm]; }
  const m = text.match(STATE_ABBR_RE);
  return m ? m[1] : null;
}

// Resolves each NEWS event's location from headline/description text using a
// static US gazetteer (no network, no API key). Priority: an explicit
// "City, ST" (exact city coords, else that state's centroid) -> a bare known
// US city name -> any US state mentioned (state centroid). Only a total miss
// leaves coords null / "Location unknown".
function geocodeNewsEvents(events) {
  for (const e of events) {
    const title = stripPublisherSuffix(e.title || '');
    const desc = e.description || '';
    let r = null;

    const cs = extractCityState(title) || extractCityState(desc);
    if (cs) {
      const c = usGeo.cityStateCoords(cs.city, cs.state);
      if (c) r = { city: cs.city, state: cs.state, lat: c.lat, lon: c.lon, precision: c.precision };
    }
    if (!r) {
      const k = usGeo.findKnownCity(title) || usGeo.findKnownCity(desc);
      if (k) r = { city: k.city, state: k.state, lat: k.lat, lon: k.lon, precision: 'city' };
    }
    if (!r) {
      const st = stateFromText(title) || stateFromText(desc);
      if (st && usGeo.STATE_CENTROIDS[st]) {
        const c = usGeo.STATE_CENTROIDS[st];
        r = { city: null, state: st, lat: c[0], lon: c[1], precision: 'state' };
      }
    }

    if (r) {
      e.city = r.city; e.state = r.state; e.lat = r.lat; e.lon = r.lon;
      e.geoPrecision = r.precision;
      e.area = r.city ? `${r.city}, ${r.state}` : r.state;
    } else {
      e.city = null; e.state = null; e.lat = null; e.lon = null;
      e.geoPrecision = 'none'; e.area = 'Location unknown';
    }
  }
}

let lastCensusCallAt = 0;

// FIRMS gives coordinates, not a place name, and `area` was showing them
// raw ("37.210, -93.290") — never acceptable to display. Unlike the NEWS
// forward lookup, Census's *reverse* geocoder (coordinates -> geography)
// works fine with no street address; verified live. Prefers "Incorporated
// Places" (a real city name) but FIRMS detections are often in wildland/
// rural areas with no incorporated place at that point — verified with a
// Yellowstone coordinate, which has no "Incorporated Places" entry at all
// — so this falls back to "County Subdivisions" then "Counties". Returns
// null (-> "Location unknown") if even the state lookup comes up empty
// (e.g. an offshore point), never a guess.
async function reverseGeocodeCoords(lat, lon) {
  const wait = Math.max(0, lastCensusCallAt + GEOCODE_RATE_MS - Date.now());
  if (wait) await new Promise(r => setTimeout(r, wait));
  lastCensusCallAt = Date.now();

  const url = `https://geocoding.geo.census.gov/geocoder/geographies/coordinates`
    + `?x=${lon}&y=${lat}&benchmark=Public_AR_Current&vintage=Current_Current&format=json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error('Census reverse geocoder HTTP ' + res.status);
  const data = await res.json();
  const geo = (data.result && data.result.geographies) || {};
  const first = key => geo[key] && geo[key][0];

  const state = (first('States') || {}).STUSAB;
  if (!state) return null;
  const place = (first('Incorporated Places') || first('County Subdivisions') || first('Counties') || {}).BASENAME;
  if (!place) return null;
  return `${place}, ${state}`;
}

// Mutates each FIRMS event's `area` in place. Same fail-soft shape as
// geocodeNewsEvents(): a cache hit or miss both resolve without a network
// call, an outage never fails the whole run, and coordinates are cached
// rounded to ~1km (2 decimal places) since nearby hotspots resolve to the
// same place — full-precision coordinates would almost never repeat.
async function geocodeFirmsEvents(events) {
  const cache = loadJSON(GEOCODE_CACHE_PATH, {});
  let dirty = false;

  for (const e of events) {
    if (e.lat == null || e.lon == null) { e.area = 'Location unknown'; continue; }
    const key = `rev:${e.lat.toFixed(2)},${e.lon.toFixed(2)}`;

    if (Object.prototype.hasOwnProperty.call(cache, key)) {
      e.area = cache[key] || 'Location unknown';
      continue;
    }

    try {
      const place = await reverseGeocodeCoords(e.lat, e.lon);
      cache[key] = place;
      dirty = true;
      e.area = place || 'Location unknown';
    } catch (err) {
      console.log('GEOCODE: reverse error for', key, err.message);
      e.area = 'Location unknown';
      // Don't cache: a transient fetch error isn't a real "no match".
    }
  }

  if (dirty) saveJSON(GEOCODE_CACHE_PATH, cache);
}

// Aftermath / retrospective / political-coverage phrases that follow a real
// loss but are not themselves a fresh job to chase. Dropped at the news filter.
const NEWS_EXCLUDE = /(oversight|report shows|survey finds|secures federal|signs bills|days later|months later|want answers|things to know|anniversary|reopen|reopening|returns home|to recovery|one year later|years later|rebuilt|rebuilding|navigates|board of education|leadership change|documentary|premiere|ruled accidental|lawsuit|settlement|study finds|data shows)/i;

// Positive US-location gate + freshness. A news lead must (a) name a US
// location — a state name/abbreviation or a known US city, in the headline or
// publisher (usGeo.mentionsUS) — rather than being filtered by a foreign
// blocklist; (b) be published within the last 7 days; and (c) not reference a
// prior year in the headline, which marks a retrospective (e.g. a 2016 Ghost
// Ship anniversary piece), not a fresh loss.
const CURRENT_YEAR = new Date().getFullYear();
function hasOldYear(title = '') {
  const re = /\b(19\d{2}|20\d{2})\b/g;
  let m;
  while ((m = re.exec(title))) { if (parseInt(m[1], 10) < CURRENT_YEAR) return true; }
  return false;
}
function isRecentLead(pubDate) {
  if (!pubDate) return true;           // missing date: don't drop on absent data
  const t = Date.parse(pubDate);
  if (isNaN(t)) return true;
  return (Date.now() - t) <= 7 * 24 * 60 * 60 * 1000;
}

const NEWS_CATEGORIES = [
  {
    hazard: 'flood',
    query: '("flood damage" OR "flooding damages" OR "flash flooding" OR "homes flooded" OR "water rescue" OR "floodwaters" OR "record flooding")',
    hint: /(flood|floodwater|water rescue|inundat|submerged|evacuat|damage|destroyed|million)/i,
  },
  {
    hazard: 'fire',
    query: '("three-alarm fire" OR "four-alarm fire" OR "multi-alarm fire" OR "warehouse fire" OR "industrial fire" OR "plant fire")',
    hint: /(three-alarm|four-alarm|multi-alarm|warehouse|industrial|plant|factory|evacuat)/i,
  },
  {
    hazard: 'collapse',
    query: '("roof collapse" OR "structural collapse" OR "building collapse" OR "partial collapse")',
    hint: /(collapse|evacuat|million|destroyed|structural)/i,
  },
  {
    hazard: 'stormdamage',
    query: '("severe storm damage" OR "storm damage" OR "tornado damage" OR "hail damage")',
    hint: /(million|destroyed|damage|evacuat|shelter|debris)/i,
  },
];

async function fetchNewsAlerts() {
  const results = await Promise.all(NEWS_CATEGORIES.map(async cat => {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(cat.query)}&hl=en-US&gl=US&ceid=US:en`;
    const res = await fetch(url, { headers: { 'User-Agent': 'beaconwatch/1.0' } });
    if (!res.ok) throw new Error(`Google News fetch failed for ${cat.hazard}: ${res.status}`);
    const xml = await res.text();
    const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];

    return items
      .map(m => {
        const block = m[1];
        const title = (block.match(/<title>([\s\S]*?)<\/title>/) || [, ''])[1]
          .replace('<![CDATA[', '').replace(']]>', '').trim();
        const link = (block.match(/<link>([\s\S]*?)<\/link>/) || [, ''])[1].trim();
        const description = (block.match(/<description>([\s\S]*?)<\/description>/) || [, ''])[1]
          .replace('<![CDATA[', '').replace(']]>', '').replace(/<[^>]+>/g, '').trim();
        const pubDate = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [, ''])[1].trim();
        return { title, link, description, pubDate };
      })
      .filter(a => a.title && a.link && cat.hint.test(a.title) && !NEWS_EXCLUDE.test(a.title)
        && isRecentLead(a.pubDate) && !hasOldYear(a.title)
        && usGeo.mentionsUS(`${a.title} ${a.description || ''}`))
      .map(a => ({
        id: `news_${cat.hazard}_${a.link}`,
        source: 'NEWS',
        hazard: cat.hazard,
        title: a.title,
        area: a.title,
        severity: 'Severe',
        headline: a.title,
        link: a.link,
        description: a.description,
        estimatedLoss: extractDollarAmount(a.title),
      }));
  }));

  return results.flat();
}

// buildingType/alarmCount/departmentCount/lossScale — see lib/buildingType.js
// for the matching itself; this is just the per-lead wiring.
//
// classifyBuildingType(text) matches whatever single string it's given and
// can't tell title from description on its own, but the spec's confidence
// rule needs exactly that distinction (high: matched in title, medium:
// matched only once description/headline is added). So this calls it up to
// twice: title alone first, then title+extra only if the first call missed
// — a hit on that second call is downgraded to 'medium'. alarmCount and
// departmentCount have no confidence concept, so they run once against the
// combined text either way.
const COMMERCIAL_BUILDING_TYPES = new Set([
  'warehouse', 'industrial', 'multifamily', 'institutional', 'retail', 'office',
  'auto_marine', 'agricultural',
]);
const LOSS_TEXT_RE = /\b(total\s+loss|destroyed|leveled|collapsed|explosion)\b/i;

function classifyLead(e) {
  // NWS alerts describe an area-wide weather hazard, not a specific
  // structure, so the building-type classifier has nothing real to match on
  // them. Worse, an NWS `headline` carries a forecast-office signature
  // ("...issued ... by NWS State College PA") whose office *city* trips
  // structure keywords — "State College" matches the 'college' institutional
  // keyword — and mislabels a bare county flood warning as a commercial
  // building lead. An NWS weather alert is never a commercial *building*
  // lead, so it gets no building type and commercial=false. Its displayed
  // severity still comes from the NWS API (see the log mapping), not scoring.
  if (e.source === 'NWS') {
    return {
      buildingType: 'other',
      typeConfidence: 'low',
      alarmCount: null,
      departmentCount: null,
      lossScale: null,
      scoredSeverity: e.severity,
      commercial: false,
    };
  }

  // Only NEWS/FIRMS reach here. `description` (NEWS only, from the geocoding
  // pass) is the real extra text; FIRMS has none, so `extra` is undefined and
  // classification runs on the title alone.
  const extra = e.description;
  const titleText = (e.title || '').toLowerCase();

  let cls = classifyBuildingType(titleText);
  if (cls.buildingType === 'other' && extra) {
    const combined = (titleText + ' ' + extra).toLowerCase();
    const combinedCls = classifyBuildingType(combined);
    if (combinedCls.buildingType !== 'other') {
      cls = { buildingType: combinedCls.buildingType, typeConfidence: 'medium' };
    }
  }

  const alarmText = (titleText + ' ' + (extra || '')).toLowerCase();
  const alarmCount = extractAlarmCount(alarmText);
  const departmentCount = extractDepartmentCount(alarmText);

  let lossScale = null;
  if (alarmCount >= 4 || departmentCount >= 5 || LOSS_TEXT_RE.test(alarmText)) lossScale = 'major';
  else if (alarmCount === 3 || departmentCount >= 3) lossScale = 'large';
  else if (alarmCount === 1 || alarmCount === 2) lossScale = 'medium';

  // Scored severity for non-NWS leads (NWS carries its own API severity, which
  // the log mapping keeps). Driven by the dollar figure in the text plus loss
  // keywords, so a 4-alarm total loss and a minor fire no longer read alike.
  const dollar = extractDollarAmount(e.title || '') || extractDollarAmount(extra || '');
  const bigMoney = /(billion|\bmillion\b|\$\s?\d[\d,.]*\s?(b|m)\b)/i.test(dollar || '');
  let scoredSeverity;
  if (lossScale === 'major' || bigMoney || /\b(collapse|collapsed|total\s+loss|leveled|explosion|mass\s+casualt)/i.test(alarmText)) {
    scoredSeverity = 'Extreme';
  } else if (lossScale === 'large' || dollar || /\b(multi-?alarm|evacuat|destroyed|displaced|injur)/i.test(alarmText)) {
    scoredSeverity = 'Severe';
  } else if (lossScale === 'medium' || /\b(damage|blaze|battl|crews)/i.test(alarmText)) {
    scoredSeverity = 'Moderate';
  } else {
    scoredSeverity = 'Minor';
  }

  return {
    buildingType: cls.buildingType,
    typeConfidence: cls.typeConfidence,
    alarmCount,
    departmentCount,
    lossScale,
    scoredSeverity,
    commercial: COMMERCIAL_BUILDING_TYPES.has(cls.buildingType),
  };
}

async function main() {
  const seen = new Set(loadJSON(STATE_PATH, []));

  const [weatherEvents, fireEvents, newsFireEvents] = await Promise.all([
    fetchWeatherAlerts(),
    fetchFireAlerts().catch(err => { console.error('FIRMS error:', err.message); return []; }),
    fetchNewsAlerts().catch(err => { console.error('News error:', err.message); return []; }),
  ]);
  const allEvents = [...weatherEvents, ...fireEvents, ...newsFireEvents];
  const newEvents = allEvents.filter(e => !seen.has(e.id));

  console.log(`Fetched ${allEvents.length} events, ${newEvents.length} new.`);

  if (newEvents.length === 0) {
    saveJSON(STATE_PATH, [...seen].slice(-2000));
    return;
  }

  // Only geocode leads we're about to log — a geocoder outage here must
  // never fail the whole run, so this step's own per-item errors already
  // fail soft, and this is a second net around the entire step.
  try {
    geocodeNewsEvents(newEvents.filter(e => e.source === 'NEWS'));
  } catch (err) {
    console.error('Geocode step error:', err.message);
  }
  try {
    await geocodeFirmsEvents(newEvents.filter(e => e.source === 'FIRMS'));
  } catch (err) {
    console.error('FIRMS reverse-geocode step error:', err.message);
  }

  // classifyLead() already never throws internally, but this is a second
  // net around the whole step per spec: a bug here must still leave the
  // lead in the feed, classified 'other', not drop the run.
  for (const e of newEvents) {
    try {
      Object.assign(e, classifyLead(e));
    } catch (err) {
      console.error('Classify error for', e.id, err.message);
      Object.assign(e, { buildingType: 'other', typeConfidence: 'low', alarmCount: null, departmentCount: null, lossScale: null, commercial: false });
    }
  }

  const logEntries = newEvents.map(e => ({
    id: e.id,
    hazard: e.hazard,
    title: e.title,
    area: e.area,
    severity: e.source === 'NWS' ? e.severity : (e.scoredSeverity || e.severity),
    headline: e.headline,
    link: e.link,
    source: e.source,
    lat: e.lat ?? null,
    lon: e.lon ?? null,
    city: e.city ?? null,
    state: e.state ?? null,
    geoPrecision: e.geoPrecision ?? null,
    estimatedLoss: e.estimatedLoss ?? null,
    buildingType: e.buildingType,
    typeConfidence: e.typeConfidence,
    alarmCount: e.alarmCount,
    departmentCount: e.departmentCount,
    lossScale: e.lossScale,
    commercial: e.commercial,
    timestamp: new Date().toISOString(),
  }));
  const existingLog = loadJSON(ALERTS_LOG_PATH, []);
  // Collapse re-issued duplicates: NWS reissues the same zone's warning with a
  // fresh id each run, and news feeds repeat identical headlines. Keep the
  // newest of each (source|title|area). FIRMS detections are left untouched
  // because their coordinates make each one genuinely distinct.
  const mergedLog = [];
  const dedupKeys = new Set();
  for (const e of [...logEntries, ...existingLog]) {
    if (e.source === 'FIRMS') { mergedLog.push(e); continue; }
    const k = (e.source || '') + '|' + (e.title || '') + '|' + (e.area || '');
    if (dedupKeys.has(k)) continue;
    dedupKeys.add(k);
    mergedLog.push(e);
  }

  // Cap aftermath pile-ups: at most 2 city-resolved NEWS leads per (hazard,
  // city) within any 7-day window, so one big event (e.g. a single LA
  // warehouse fire covered by a dozen outlets) can't flood the feed. Weather
  // and location-unknown leads pass through untouched. mergedLog is newest
  // first, so the two kept per group are the most recent.
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
  const cityCatKept = {};
  const cappedLog = mergedLog.filter(e => {
    if (e.source !== 'NEWS' || !e.city) return true;
    const key = `${e.hazard}|${(e.city || '').toLowerCase()},${(e.state || '').toLowerCase()}`;
    const t = Date.parse(e.timestamp) || 0;
    const kept = cityCatKept[key] || (cityCatKept[key] = []);
    if (kept.filter(x => Math.abs(x - t) <= SEVEN_DAYS_MS).length >= 2) return false;
    kept.push(t);
    return true;
  });

  // Keep the hard cap, and also drop anything older than ~30 days so the feed
  // is a rolling recent window instead of a slowly-staling backlog. Records
  // with no timestamp or an unparseable one are kept (never dropped on a bad
  // date) — only an explicitly old record rolls off.
  const cutoff = Date.now() - LOG_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  const freshLog = cappedLog.filter(e => {
    if (!e.timestamp) return true;
    const t = Date.parse(e.timestamp);
    return isNaN(t) || t >= cutoff;
  });
  saveJSON(ALERTS_LOG_PATH, freshLog.slice(0, LOG_RETENTION));

  // Mark everything we just logged as seen so it isn't re-logged next run.
  newEvents.forEach(e => seen.add(e.id));
  saveJSON(STATE_PATH, [...seen].slice(-2000));
  console.log(`Logged ${newEvents.length} new events. No emails sent (digest worker handles delivery).`);
}

// Only run the live monitor when invoked directly (node check-alerts.js), so
// the classifiers can be require()'d from tests/validation without triggering
// a real NWS/FIRMS/News fetch.
if (require.main === module) {
  main().catch(err => {
    console.error('Fatal error:', err);
    process.exitCode = 1;
  });
}

module.exports = { classifyLead, NEWS_EXCLUDE, hasOldYear, isRecentLead, fetchNewsAlerts };
