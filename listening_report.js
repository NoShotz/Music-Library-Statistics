// All dates/times in the report are shown in this fixed IANA timezone, no matter
// where the browser/machine happens to be. Change it here if you move.
const REPORT_TIMEZONE = 'America/Toronto';
const _tzParts = new Intl.DateTimeFormat('en-US', {
  timeZone: REPORT_TIMEZONE, hourCycle: 'h23',
  year:'numeric', month:'numeric', day:'numeric', hour:'numeric', minute:'numeric', second:'numeric'
});
// Intl formatters are slow to construct, so each distinct date format is built
// once here rather than on every call (a heatmap formats a label per day).
// All three are for calendar dates held as UTC midnights, hence timeZone:'UTC'.
const DATE_FORMATTERS = {
  nice:       new Intl.DateTimeFormat('en-US', { month:'short', day:'numeric', year:'numeric', timeZone:'UTC' }),   // Mar 7, 2026
  monthYear:  new Intl.DateTimeFormat('en-US', { month:'long', year:'numeric', timeZone:'UTC' }),                   // March 2026
  monthShort: new Intl.DateTimeFormat('en-US', { month:'short', timeZone:'UTC' }),                                  // Mar
  dayMonth:   new Intl.DateTimeFormat('en-US', { month:'short', day:'numeric', timeZone:'UTC' })                    // Mar 7
};
function formatUtcDate(kind, d){
  return isNaN(d) ? 'Invalid Date' : DATE_FORMATTERS[kind].format(d);
}

// UTC offset (in hours, e.g. -4 in summer / -5 in winter for Toronto) that
// REPORT_TIMEZONE has at the instant `ms`. DST-aware per timestamp.
function tzOffsetExact(ms){
  const p = {};
  for(const {type, value} of _tzParts.formatToParts(new Date(ms))) p[type] = value;
  const wallAsUtc = Date.UTC(+p.year, +p.month-1, +p.day, +p.hour, +p.minute, +p.second);
  return (wallAsUtc - Math.floor(ms/1000)*1000) / 3600000;
}
// Asking the formatter for every one of ~15k scrobbles is slow, but the offset
// only changes at a DST transition, and a zone has at most one in any given
// week. So per UTC week: read the offset at both ends; if they match it holds
// all week, and if they differ, find the exact second of the change once
// (binary search) and use it to answer any timestamp in that week.
const TZ_WEEK_MS = 7 * 86400000;
const _tzWeeks = new Map();
function utcOffsetHoursAt(ms){
  const sec = Math.floor(ms / 1000) * 1000;   // the offset is a function of the whole second
  const week = Math.floor(ms / TZ_WEEK_MS);
  let w = _tzWeeks.get(week);
  if(!w){
    const lo = week * TZ_WEEK_MS, hi = lo + TZ_WEEK_MS - 1000;
    const before = tzOffsetExact(lo), after = tzOffsetExact(hi);
    let changeAt = null;
    if(before !== after){
      let a = lo / 1000, b = hi / 1000;                 // offset is `before` at a, `after` at b
      while(b - a > 1){ const m = Math.floor((a + b) / 2); if(tzOffsetExact(m * 1000) === before) a = m; else b = m; }
      changeAt = b * 1000;                               // first whole second with the new offset
    }
    w = { before, after, changeAt };
    _tzWeeks.set(week, w);
  }
  return w.changeAt === null || sec < w.changeAt ? w.before : w.after;
}

// ---------- theme colors from CSS custom properties ----------
// Only semantic --color-* tokens (defined in styles.css). Never raw palette names.
function cssVar(name){
  let v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  for(let i=0; i<6 && v.startsWith('var('); i++){
    const m = v.match(/^var\(\s*(--[^,\s)]+)\s*(?:,\s*([^)]+))?\)/);
    if(!m) break;
    const next = getComputedStyle(document.documentElement).getPropertyValue(m[1]).trim();
    v = next || (m[2] || '').trim();
  }
  return v;
}
// The theme colors never change while the page is open, so each one is
// resolved once and remembered (a heatmap asks for the same two colors for every
// cell). If a runtime theme switch is ever added, these two caches need clearing.
let _colorCtx = null;
const _cssColorCache = new Map();
const _cssColorRgbCache = new Map();
function cssColor(name){
  if(_cssColorCache.has(name)) return _cssColorCache.get(name);
  let out = cssVar(name);
  if(out){
    try {
      // The canvas turns any CSS color syntax into a normalized color string.
      const ctx = _colorCtx || (_colorCtx = document.createElement('canvas').getContext('2d'));
      ctx.fillStyle = '#000';
      ctx.fillStyle = out;
      const resolved = String(ctx.fillStyle);
      if(resolved && resolved !== '#000000') out = resolved;
    } catch(e){}
  }
  _cssColorCache.set(name, out);
  return out;
}
function cssColorRgb(name){
  let rgb = _cssColorRgbCache.get(name);
  if(!rgb){
    const raw = String(cssColor(name));
    const hex = raw.match(/^#([0-9a-fA-F]{6})$/);
    const parts = raw.match(/(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    if(hex){ const n = parseInt(hex[1], 16); rgb = [(n>>16)&255, (n>>8)&255, n&255]; }
    else if(parts) rgb = [+parts[1], +parts[2], +parts[3]];
    else rgb = [0,0,0];
    _cssColorRgbCache.set(name, rgb);
  }
  return rgb;
}


let SCROBBLES = null;      // raw scrobbles from lastfm_data.json
let ENRICHED = null;       // scrobbles + derived local-date fields, sorted ascending
let LIBRARY = null;        // null until library_data.json loads successfully
// Alias registries -- see "alias registries" below. Each maps the normalized form
// of every spelling (title or alias) of a library artist/track/album to one entry.
let ARTIST_ALIASES = null;      // normArtist(spelling)              -> {title, forms, country} (country e.g. "England; United Kingdom")
let TRACK_META = null;          // "normArtist|||normTrack(spelling)" -> {title, forms, year, length_sec, album}
let ALBUM_ALIASES = null;       // "normArtist|||normAlbum(spelling)" -> {title, forms, year}
let ALBUM_BY_TITLE = null;      // normAlbum(title) -> album entry from any artist (titles only, first wins)
let ALBUM_RELATED = null;       // "normArtist|||normAlbum" -> sorted unique normArtists sharing the album (self + otherArtists)
let GLOBAL_FIRST = null;   // {firstArtist, firstAlbum, firstTrack} -> earliest ENRICHED record
let PERIOD_INDEXES = null; // {year:[...], month:[...], week:[...]} continuous, ascending

const CHART_REFS = {};     // holds Chart.js instances so we can destroy/recreate on re-render
const MAP_REFS = {};       // holds jsVectorMap instances so we can destroy/recreate on re-render

const STATE = { reportType: 'year', reportKey: null };

// Sets .textContent on an element if (and only if) it actually exists in the
// current HTML. Optional page elements -- like the description paragraphs --
// get trimmed sometimes; a missing one should never throw and take down the
// rest of a render function with it.
function setText(id, text){
  const el = document.getElementById(id);
  if(el) el.textContent = text;
}

// Escapes text (artist/album/track names, filter labels) for insertion into
// innerHTML or a double-quoted attribute. Entities that are already present
// ("&amp;", "&#39;") are left alone, so a name that arrives HTML-encoded in
// the data keeps displaying exactly as it always has; only stray &, <, > and
// " are escaped.
function esc(v){
  return String(v == null ? '' : v)
    .replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]*|#\d+|#[xX][0-9a-fA-F]+);)/g, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Records shown in the Overview's and Reports' lists/side stats. Report
// discovery lists are capped at this many rows.
const DISCOVERY_LIMIT = 5;
const MS_PER_DAY = 86400000;
const TOP_LIST_SIZE = 5;   // rows in each "top" list on the Overview and Reports

// Shows or hides an element (or the element with this id). `shown` is the
// display value used when visible (default 'block').
function setVisible(target, visible, shown){
  const el = typeof target === 'string' ? document.getElementById(target) : target;
  el.style.display = visible ? (shown || 'block') : 'none';
}

async function boot(){
  // 1. Load the raw, unmodified Last.fm export -- required
  let raw;
  try {
    const res = await fetch('./lastfm_data.json', {cache:'no-store'});
    if(!res.ok) throw new Error('HTTP ' + res.status);
    raw = await res.json();
    if(!raw.scrobbles || !Array.isArray(raw.scrobbles)) throw new Error('unexpected shape: missing scrobbles[]');
  } catch(err){
    console.error('Failed to load lastfm_data.json', err);
    setVisible('loadError', true);
    return;
  }
  SCROBBLES = raw.scrobbles;
  setVisible('mainWrap', true);
  document.getElementById('heroUser').textContent = raw.username || '';

  // 2. Try to load the library metadata (artist country, release year, track length) -- optional
  try {
    const res2 = await fetch('./library_data.json', {cache:'no-store'});
    if(res2.ok){
      LIBRARY = await res2.json();
      buildLibraryLookups();
    }
  } catch(err){
    console.log('library_data.json not found yet; country/hours/decade stats hidden.', err);
  }

  ENRICHED = enrich(SCROBBLES);
  GLOBAL_FIRST = buildGlobalFirstSeen(ENRICHED);
  PERIOD_INDEXES = buildPeriodIndexes(ENRICHED);

  renderOverviewContent(computeOverviewData());
  initTabs();
  initReportControls();
  initLibrarySubTabs();
  initLibrarySearch();
  initLibraryDateControls();
  // The Reports and Library tabs are drawn when they're opened (the tab buttons
  // and goToLibrary() always render them), not here while they're hidden.
  // The library check isn't needed for the first paint either.
  afterFirstPaint(initLibraryHealth);
}

// Runs `fn` just after the browser has painted the page.
function afterFirstPaint(fn){
  requestAnimationFrame(()=> setTimeout(fn, 0));
}

function buildLibraryLookups(){
  TRACK_META = {};
  ALBUM_RELATED = {};
  ALBUM_ALIASES = {};
  ALBUM_BY_TITLE = {};
  ARTIST_ALIASES = {};
  if(!LIBRARY || !Array.isArray(LIBRARY.artists)) return;

  // aliases[] on an artist (e.g. "Глюкоза" for "Glukoza") links scrobble spellings
  // to the library primary name for metadata, art paths, and filters. A track
  // can have aliases[] too (e.g. "Oye Como Va" for "Oye Cómo Va"), so a title
  // spelled differently on Last.fm still finds its year, length and album.
  // Albums take aliases[] the same way (e.g. a "(Remastered)" edition title).
  const relatedRaw = {}; // normArtist|||normAlbum -> Set of normArtists
  LIBRARY.artists.forEach(a=>{
    const canon = a.artist;
    const nameForms = aliasForms(canon, a.aliases);
    registerAlias(ARTIST_ALIASES, [null], normArtist, { title: canon, forms: nameForms, country: a.artistCountry });
    const na = normArtist(canon); // primary key used for ALBUM_RELATED
    (a.albums||[]).forEach(al=>{
      const nal = normAlbum(al.album);
      const baseKey = joinKey(na, nal);
      // Every album title form, under the owner's name forms and any
      // otherArtists, resolves to the library's primary title.
      const albumEntry = { title: al.album, forms: aliasForms(al.album, al.aliases), year: al.year };
      registerAlias(ALBUM_ALIASES, nameForms.concat(al.otherArtists || []).map(normArtist), normAlbum, albumEntry);
      if(!ALBUM_BY_TITLE[nal]) ALBUM_BY_TITLE[nal] = albumEntry;
      if(!relatedRaw[baseKey]) relatedRaw[baseKey] = new Set();
      relatedRaw[baseKey].add(na);
      (al.otherArtists||[]).forEach(other=>{
        relatedRaw[baseKey].add(normArtist(other));
      });
      (al.tracks||[]).forEach(t=>{
        // Filed under every artist name form (so Cyrillic scrobbles hit the same
        // meta) and every track title form (title + aliases[]).
        registerAlias(TRACK_META, nameForms.map(normArtist), normTrack, {
          title: t.title, forms: aliasForms(t.title, t.aliases),
          year: al.year, length_sec: parseLength(t.length), album: al.album
        });
      });
    });
  });

  // Second pass: make the related sets symmetric and sorted so every participant
  // of a soundtrack ends up with the same canonical key.
  Object.keys(relatedRaw).forEach(baseKey=>{
    const artists = Array.from(relatedRaw[baseKey]).sort();
    if(artists.length < 2) return; // ordinary album, leave as-is
    // Propagate the full set under every participant's base key
    artists.forEach(na=>{
      const nal = splitKey(baseKey)[1];
      const k = joinKey(na, nal);
      ALBUM_RELATED[k] = artists;
    });
  });
}

function parseLength(str){
  if(!str) return null;
  const parts = String(str).split(':').map(Number);
  if(parts.some(isNaN)) return null;
  return parts.reduce((acc,v)=>acc*60+v, 0);
}

// ---------- normalization / date helpers ----------
// Keep Unicode letters/numbers so non-Latin names aren't wiped to "".
// Latin↔Cyrillic (etc.) still need library_data.json aliases[] to link spellings.
function normArtist(s){
  return String(s).toLowerCase()
    .replace(/&/g,'and')
    .replace(/[^\p{L}\p{N} ]/gu,'')
    .replace(/\s+/g,' ')
    .trim()
    .replace(/^the /,'');
}
function normTrack(s){
  return String(s).toLowerCase()
    .replace(/&/g,'and')
    .replace(/[^\p{L}\p{N} ]/gu,'')
    .replace(/\s+/g,' ')
    .trim();
}
function normAlbum(s){
  return normTrack(s);
}

// ---------- alias registries (artists, tracks, albums) ----------
// library_data.json lets an artist, album or track carry aliases[] -- other
// spellings it goes by ("Глюкоза" for "Glukoza", "Oye Como Va" for "Oye Cómo
// Va", an album's "(Remastered)" title). Every library entry becomes
// {title, forms: [title, ...aliases], ...}, filed under the normalized form of
// each of its spellings, so a name spelled any way finds the same entry. Tracks
// and albums are also scoped by the artist (every name form of the owner, plus
// an album's otherArtists), so identical titles by different artists stay apart.

function aliasForms(title, aliases){
  return [title].concat(Array.isArray(aliases) ? aliases : []);
}
// File `entry` under each of its spellings, for every scope (null = unscoped).
function registerAlias(registry, scopeKeys, norm, entry){
  scopeKeys.forEach(scope=>{
    entry.forms.forEach(form=>{
      const k = norm(form);
      if(scope == null){ if(k) registry[k] = entry; }
      else registry[joinKey(scope, k)] = entry;
    });
  });
}
function findAlias(registry, scopeKey, norm, name){
  if(!registry || name == null) return undefined;
  return registry[scopeKey == null ? norm(name) : joinKey(scopeKey, norm(name))];
}
// What a search should match for `name`: as given, plus every library spelling.
function searchNamesFor(entry, name){
  return entry ? [name, ...entry.forms] : [name];
}

// The library's spelling of an artist, album or track, matched by normalized
// name and resolving aliases; the name as given when the library doesn't know
// it. Used for on-disk art filenames, for every user-visible label (so the UI
// shows library spelling, not whatever casing the Last.fm export used) and for
// grouping, via the `ca`/`ct`/`cal` fields on each scrobble.
function canonicalArtistName(artistName){
  const e = findAlias(ARTIST_ALIASES, null, normArtist, artistName);
  return e ? e.title : artistName;
}
// Single match key: aliases collapse to the same norm as the primary library name.
function artistMatchKey(artistName){
  return normArtist(canonicalArtistName(artistName));
}
// Tracks stay scoped to their artist: two artists sharing a title is common
// and not "the same" track.
function canonicalTrackName(artistName, trackName){
  const e = findAlias(TRACK_META, artistMatchKey(artistName), normTrack, trackName);
  return e ? e.title : trackName;
}
// Albums match within the artist first (title or alias), then fall back to any
// artist's album with the same title (titles only -- aliases never leak across
// artists), which covers Various Artists / soundtracks where the scrobble's
// artist may not be the album's library owner.
function canonicalAlbumName(artistName, albumName){
  if(!ALBUM_ALIASES || !albumName) return albumName;
  const e = findAlias(ALBUM_ALIASES, artistMatchKey(artistName), normAlbum, albumName)
         || ALBUM_BY_TITLE[normAlbum(albumName)];
  return e ? e.title : albumName;
}
function albumYear(artistName, albumName){
  if(!LIBRARY || !Array.isArray(LIBRARY.artists) || !albumName) return null;
  const scoped = artistName ? findAlias(ALBUM_ALIASES, artistMatchKey(artistName), normAlbum, albumName) : null;
  if(scoped && scoped.year) return scoped.year;
  const any = ALBUM_BY_TITLE && ALBUM_BY_TITLE[normAlbum(albumName)];
  return (any && any.year) || null;
}

// ---------- composite key helpers ----------
// Two-part identity keys are used throughout (album keys, track keys, both
// normalized and raw) by joining with '|||' -- a separator that can't appear
// in a real artist/album/track name. These wrappers keep that convention in
// one place instead of every call site hand-building/parsing the join.
function joinKey(a, b){ return a + '|||' + b; }
function splitKey(key){ return key.split('|||'); }
function trackKey(artist, track){ return joinKey(artist, track); }
function normTrackKey(artist, track){ return joinKey(normArtist(artist), normTrack(track)); }

// Canonical album identity for aggregation.
// Ordinary albums: "normArtist|||normAlbum"
// Soundtrack / multi-artist albums (via otherArtists): "artist1|artist2|...|||normAlbum"
// so all contributing artists collapse to one album entity.
function albumKey(r){
  return albumKeyFor(r.na, r.nal);
}
// The same key from a normalized artist and album (also used for library entries).
function albumKeyFor(na, nal){
  const base = joinKey(na, nal);
  const related = ALBUM_RELATED && ALBUM_RELATED[base];
  if(related && related.length > 1){
    return joinKey(related.join('|'), nal);
  }
  return base;
}

// Display name for an album key produced by albumKey().
// Multi-artist (soundtrack) keys contain '|' in the artist portion → "Various Artists".
// Ordinary keys fall back to the first-seen record, then through canonicalName so
// library_data.json spelling wins over whatever casing the scrobble export used.
function albumDisplay(key){
  const first = GLOBAL_FIRST && GLOBAL_FIRST.firstAlbum[key];
  const parts = splitKey(key);
  const artistPart = parts[0] || '';
  const isVarious = artistPart.includes('|');
  const rawArtist = isVarious ? 'Various Artists' : (first ? first.artist : artistPart);
  const rawAlbum  = first ? (first.cal || first.album) : (parts[parts.length-1] || '');
  // For various-artist keys, pass the first scrobble's artist (if any) so the
  // album can still be found under that participant in library_data.json.
  const lookupArtist = first ? first.artist : rawArtist;
  return {
    artist: isVarious ? 'Various Artists' : canonicalArtistName(rawArtist),
    album:  canonicalAlbumName(lookupArtist, rawAlbum)
  };
}

function localDate(ms){
  return new Date(ms + utcOffsetHoursAt(ms)*3600*1000);
}
function pad2(n){ return String(n).padStart(2, '0'); }
// "2026-03" and "2026-03-07" style keys used for months and days throughout.
function monthKeyFor(year, month){ return year + '-' + pad2(month); }
function dayKeyFor(monthKey, day){ return monthKey + '-' + pad2(day); }
function ymd(d){
  return dayKeyFor(monthKeyFor(d.getUTCFullYear(), d.getUTCMonth()+1), d.getUTCDate());
}
function fmtNum(n){ return n.toLocaleString(); }
// counts[key] += 1, starting a missing key at 0.
function tally(counts, key){ counts[key] = (counts[key]||0) + 1; }
// value as a percentage of total, rounded to 1 decimal place, or null if
// total is falsy/zero. Shared by every stat, chart, and tooltip that shows
// "X (Y%)" style figures.
// Rounds to one decimal place.
function round1(x){ return Math.round(x * 10) / 10; }
function pct1(value, total){
  return total ? Math.round(value/total*1000)/10 : null;
}
// "N scrobble(s) (X%)" -- the count/percent line every tooltip on the site
// shows (heatmap, clock, map, and every Chart.js tooltip callback).
function scrobbleLine(count, total){
  const pct = pct1(count, total);
  return `${fmtNum(count)} scrobble${count===1?'':'s'}${pct!=null ? ' ('+pct+'%)' : ''}`;
}
// Standard tooltip footer for anything that navigates to the Library on
// click. `clickable` should be the exact same value/expression the caller
// uses to decide whether its click handler actually navigates (a truthy
// target, a resolved row, etc.), so this footer can never appear on
// something that isn't actually clickable, or stay silent on something that is.
function libraryFooter(clickable){
  return clickable ? 'Click to view in Library' : '';
}
// Unified library-navigation helper for both Chart.js charts and plain DOM
// hover surfaces -- one function, one call shape: libraryLink(el, config).
//
//   // Chart.js -- el is the <canvas> passed to `new Chart(...)`. config is
//   // {resolveTarget, navigate}: resolveTarget(datasetIndex, dataIndex)
//   // returns the navigation target (or falsy if not clickable). Returns
//   // {onClick, onHover} to spread into the chart's options.
//   const canvas = document.getElementById('reportDowChart');
//   const link = libraryLink(canvas, {resolveTarget: weekBarDate, navigate: goToLibraryScrobblesByDate});
//   new Chart(canvas, { options: { onClick: link.onClick, onHover: link.onHover, ... } });
//   // chartJsExternalTooltip reads resolveTarget back off the canvas element
//   // itself (see the WARNING below for why it's stashed there and not in
//   // Chart.js's options), so there's nothing else to wire up.
//
//   // DOM (heatmap cells, clock wedges, map regions) -- config is
//   // {resolve, position, navigate}: resolve(evt) returns null (no tooltip)
//   // or {title, lines, clickTarget}; footer + click are driven by
//   // clickTarget, the same idea as resolveTarget above.
//   libraryLink(cell, {resolve, position, navigate});
//
// Both overloads hide the shared tooltip before navigating -- a click never
// moves the mouse, so without this the floating tooltip is left stranded
// over whatever tab/panel the click just navigated to. Callers never need
// to remember this themselves.
function libraryLink(el, config){
  if(el instanceof HTMLCanvasElement){
    const {resolveTarget, navigate} = config;
    // WARNING: never put resolveTarget (or any function value) anywhere
    // inside the options object passed to `new Chart(...)` -- Chart.js's
    // option proxy treats any function it finds there as a "scriptable
    // option" and tries to auto-invoke it, which for this shape throws
    // "Recursion detected: resolveTarget->valueOf->resolveTarget". Stashing
    // it as a plain property on the canvas element itself sidesteps that
    // entirely -- it's a regular DOM node, untouched by Chart.js's options
    // machinery -- and it's readable the instant this call returns, so
    // there's no separate registration step and no dependency on Chart.js's
    // internal event-callback ordering (unlike stashing it lazily from
    // inside onHover/onClick, which could miss the chart's very first hover).
    el._libraryResolveTarget = resolveTarget;
    return {
      onClick(evt, elements){
        if(!elements.length) return;
        const {datasetIndex, index} = elements[0];
        const target = resolveTarget(datasetIndex, index);
        if(target){
          hideTooltip(getSharedTooltip());
          navigate(target);
        }
      },
      onHover(evt, elements){
        const clickable = elements.length && resolveTarget(elements[0].datasetIndex, elements[0].index);
        evt.native.target.style.cursor = clickable ? 'pointer' : 'default';
      }
    };
  }
  // DOM overload (heatmap cells, clock wedges, map regions)
  const {resolve, position, navigate} = config;
  el.addEventListener('mouseenter', evt=>{
    const r = resolve(evt);
    if(!r) return;
    const tt = getSharedTooltip();
    tt.innerHTML = tooltipHtml({title: r.title, lines: r.lines, footer: libraryFooter(r.clickTarget)});
    position(tt, evt);
    showTooltip(tt);
  });
  el.addEventListener('mouseleave', () => hideTooltip(getSharedTooltip()));
  if(navigate){
    el.addEventListener('click', evt => {
      const r = resolve(evt);
      if(r && r.clickTarget){
        hideTooltip(getSharedTooltip());
        navigate(r.clickTarget);
      }
    });
  }
}

// ---------- artist/album art ----------
// Matches the same sanitization used to name the files on disk (Windows-
// invalid characters -> underscore, trailing spaces/dots stripped).
function sanitizeArtFilename(name){
  return String(name)
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/[ .]+$/, '');
}
// 1x1 transparent gif -- swapped in when neither jpg nor png exists, so a
// missing image quietly falls back to the thumbnail's plain background color
// instead of the browser's broken-image icon.
const ART_BLANK_PX = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBTAA7';

function formatAlbumTitle(artistName, albumName){
  if(!albumName) return '';
  const y = albumYear(artistName, albumName);
  return y != null ? `${albumName} (${y})` : albumName;
}

// Lazily-built, memoized na -> {artist, album} for that artist's most-
// scrobbled album, used to fall back an artist's thumbnail to their top
// album's art when the artist doesn't have their own image on disk.
let ARTIST_TOP_ALBUM_CACHE = null;
function getArtistTopAlbum(artistName){
  if(!ARTIST_TOP_ALBUM_CACHE){
    ARTIST_TOP_ALBUM_CACHE = {};
    const counts = {}; // na -> { albumKeyStr -> count }
    ENRICHED.forEach(r=>{
      const ak = albumKey(r);
      counts[r.na] = counts[r.na] || {};
      tally(counts[r.na], ak);
    });
    Object.keys(counts).forEach(na=>{
      let bestKey = null, bestCount = -1;
      Object.entries(counts[na]).forEach(([k,c])=>{ if(c>bestCount){ bestCount=c; bestKey=k; } });
      if(bestKey) ARTIST_TOP_ALBUM_CACHE[na] = albumDisplay(bestKey); // {artist, album}
    });
  }
  return ARTIST_TOP_ALBUM_CACHE[artistMatchKey(artistName)] || null;
}

// Which folder/name to use for a given row type. Album rows use the album's
// own art; track rows look up that track's album via TRACK_META (from
// library_data.json) and use its art too, falling back to the artist's image
// only if there's no library data or the track isn't found in it. Names are
// always run through the canonical* helpers so on-disk filenames (named from
// the library export) match even when the scrobble has different casing.
function artFor(itemType, it){
  if(itemType === 'album' && LIBRARY && Array.isArray(LIBRARY.artists)){
    return {folder:'albums', name: canonicalAlbumName(it.artist, it.album)};
  }

  if(itemType === 'track' && TRACK_META){
    const meta = TRACK_META[
      normTrackKey(it.artist, it.track)
    ];

    if(meta && meta.album){
      return {folder:'albums', name: canonicalAlbumName(it.artist, meta.album)};
    }
  }

  return {folder:'artists', name: canonicalArtistName(it.artist)};
}
function artThumbHtml(itemType, it){
  if(!itemType) return '';
  const {folder, name} = artFor(itemType, it);
  return `<img class="art-thumb" data-art-folder="${folder}" data-art-name="${esc(name)}">`;
}
// Called after setting a list's innerHTML: wires up each .art-thumb's actual
// src with a jpg -> png fallback chain, since the art is a mix of both
// formats and we don't know which one a given file is ahead of time. For
// artist thumbnails specifically, if the artist has no image of their own,
// falls back to their most-scrobbled album's art (jpg -> png) before finally
// giving up and showing a blank placeholder.
// Tries each candidate URL in order (each is only computed when its turn
// comes up, since the album-art fallback below needs a lookup that's wasted
// work whenever the thumbnail's own image loads fine), falling back to a
// blank placeholder once every candidate has failed to load.
function loadFirstAvailable(img, urlFns){
  let i = 0;
  const tryNext = () => {
    if(i >= urlFns.length){ img.src = ART_BLANK_PX; img.onerror = null; return; }
    const url = urlFns[i++]();
    if(url == null){ tryNext(); return; }
    img.onerror = tryNext;
    img.src = url;
  };
  tryNext();
}
function bindArtThumbs(container){
  if(!container) return;
  container.querySelectorAll('.art-thumb[data-art-name]').forEach(img=>{
    const folder = img.dataset.artFolder;
    const rawName = img.dataset.artName;
    const safe = sanitizeArtFilename(rawName);
    img.removeAttribute('data-art-name'); // guards against re-binding if this container gets bound twice
    const base = 'images/' + folder + '/' + encodeURIComponent(safe);

    // Computed once, lazily, on first use by either fallback URL below.
    let topAlbumBase; // undefined = not yet computed; null = no fallback available
    const topAlbumUrl = ext => {
      if(topAlbumBase === undefined){
        const top = folder==='artists' ? getArtistTopAlbum(rawName) : null;
        topAlbumBase = top ? 'images/albums/' + encodeURIComponent(sanitizeArtFilename(canonicalAlbumName(top.artist, top.album))) : null;
      }
      return topAlbumBase ? topAlbumBase + ext : null;
    };

    loadFirstAvailable(img, [
      () => base + '.jpg',
      () => base + '.png',
      () => topAlbumUrl('.jpg'),
      () => topAlbumUrl('.png'),
    ]);
  });
}
function fmtDateNice(dateStr){
  if(!dateStr) return '—';
  return formatUtcDate('nice', new Date(dateStr+'T00:00:00Z'));
}
// Last calendar day of a month (month is 1–12). Leap-year aware.
//
// dateStr values elsewhere are REPORT_TIMEZONE wall dates (enrich() → localDate()
// → ymd()): the Y/M/D numbers already represent the report timezone's calendar,
// not the browser's. So once we have those integers, pure UTC Date arithmetic
// on them is the right way to ask "how many days does this calendar month have"
// — same pattern reportPeriodDateBounds uses for month ranges.
function daysInMonth(year, month){
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}
// Library callout phrase for a {from,to} YYYY-MM-DD range (REPORT_TIMEZONE wall
// dates). Collapses whole calendar years and months; single day → "on …"; else
// "from … – …".
function fmtLibraryDateRangePhrase(from, to){
  if(from && to && from === to){
    return `on <b>${fmtDateNice(from)}</b>`;
  }
  if(from && to){
    const [fy, fm, fd] = from.split('-').map(Number);
    const [ty, tm, td] = to.split('-').map(Number);
    if(fy === ty && fm === 1 && fd === 1 && tm === 12 && td === 31){
      return `in <b>${fy}</b>`;
    }
    if(fy === ty && fm === tm && fd === 1 && td === daysInMonth(fy, fm)){
      const label = formatUtcDate('monthYear', new Date(Date.UTC(fy, fm-1, 1)));
      return `in <b>${label}</b>`;
    }
  }
  const fromLbl = from ? fmtDateNice(from) : '…';
  const toLbl = to ? fmtDateNice(to) : '…';
  return `from <b>${fromLbl}</b> – <b>${toLbl}</b>`;
}
// Full local date+time for a scrobble's raw epoch-ms timestamp, e.g. "Aug 19, 2026, 3:45 PM".
// Follows the same convention as the rest of the file: localDate() shifts the
// Date's internal value by the REPORT_TIMEZONE offset at that instant, then UTC
// getters read it back out as wall-clock values (independent of the system timezone).
function fmtDateTime(ms){
  const ld = localDate(ms);
  const dateStr = formatUtcDate('nice', ld);
  const hh = ld.getUTCHours();
  const mm = pad2(ld.getUTCMinutes());
  const hh12 = (hh%12===0?12:hh%12);
  const ampm = hh<12 ? 'AM' : 'PM';
  return `${dateStr}, ${hh12}:${mm} ${ampm}`;
}
// Decomposes a duration into days/hours/minutes, or null for no data.
// Shared by fmtDuration (abbreviated, "3d 4h 12m") and fmtDurationWords
// (word-form, "3 days, 4 hours"), which otherwise differ only in how they
// join these same three numbers into text.
function durationParts(totalSeconds){
  if(totalSeconds==null) return null;
  const totalMin = Math.round(totalSeconds/60);
  return {
    days: Math.floor(totalMin/1440),
    hours: Math.floor((totalMin%1440)/60),
    mins: totalMin%60
  };
}
function fmtDuration(totalSeconds){
  const d = durationParts(totalSeconds);
  if(!d) return '—';
  const parts = [];
  if(d.days) parts.push(d.days+'d');
  if(d.hours||d.days) parts.push(d.hours+'h');
  parts.push(d.mins+'m');
  return parts.join(' ');
}
// word-form duration for the quick-facts cards, e.g. "1 day, 6 hours"
function fmtDurationWords(totalSeconds){
  const d = durationParts(totalSeconds);
  if(!d) return '—';
  const parts = [];
  if(d.days) parts.push(d.days+' day'+(d.days===1?'':'s'));
  if(d.hours) parts.push(d.hours+' hour'+(d.hours===1?'':'s'));
  if(!d.days && !d.hours) parts.push(d.mins+' minute'+(d.mins===1?'':'s'));
  return parts.join(', ');
}
// compact "10 Aug" for the busiest-day quick fact
function fmtDayMonth(dateStr){
  if(!dateStr) return '';
  const d = new Date(dateStr+'T00:00:00Z');
  return d.getUTCDate() + ' ' + formatUtcDate('monthShort', d);
}
function isLeapYear(y){ return (y%4===0 && y%100!==0) || y%400===0; }
function mondayOf(dateStr){
  const d = new Date(dateStr+'T00:00:00Z');
  const dow = d.getUTCDay(); // 0 Sun..6 Sat
  const diff = (dow+6)%7;    // days since Monday
  d.setUTCDate(d.getUTCDate()-diff);
  return ymd(d);
}
function mondayIndex(dowSun0){ return (dowSun0+6)%7; } // Sun=0..Sat=6 -> Mon=0..Sun=6

// ---------- enrichment ----------
function enrich(scrobbles){
  // How a scrobble's names resolve against the library depends only on its
  // artist, album and track text, and ~15k plays are only a few hundred
  // distinct spellings -- so each spelling is resolved once and reused. The
  // cache key is the scrobbled text itself (not a normalized form), so an alias
  // spelling and its primary spelling are separate entries that both resolve to
  // the same library entry, and the same album under two different artists
  // (a soundtrack's otherArtists) resolves per artist.
  const identities = new Map();
  const identityOf = r => {
    const key = [r.artist, r.album, r.track].map(v => typeof v + ':' + v).join('\u0001');
    let id = identities.get(key);
    if(!id){
      // `ca`/`ct`/`cal` are the artist, track and album under the library's
      // primary names, so a scrobble spelled with an alias (Глюкоза,
      // "Free Bird") counts as the same artist/track/album everywhere things are
      // grouped, counted or looked up. artistMatchKey collapses aliases so
      // albumKey, country and library filters agree with library_data.json.
      const ct = canonicalTrackName(r.artist, r.track);
      const cal = canonicalAlbumName(r.artist, r.album);
      id = { ca: canonicalArtistName(r.artist), ct, cal, na: artistMatchKey(r.artist), nt: normTrack(ct), nal: normAlbum(cal) };
      identities.set(key, id);
    }
    return id;
  };
  const weekStarts = new Map();
  return scrobbles.map(r=>{
    const ld = localDate(r.date);
    const dateStr = ymd(ld);
    const year = ld.getUTCFullYear();
    const month = ld.getUTCMonth()+1;
    const monthKey = monthKeyFor(year, month);
    let weekStart = weekStarts.get(dateStr);
    if(weekStart === undefined){ weekStart = mondayOf(dateStr); weekStarts.set(dateStr, weekStart); }
    const id = identityOf(r);
    // `artist`/`track`/`album` stay exactly as scrobbled (search matches on them).
    return {
      artist: r.artist, track: r.track, album: r.album, date: r.date,
      ca: id.ca, ct: id.ct, cal: id.cal,
      dateStr, year, monthKey, weekStart,
      hour: ld.getUTCHours(), dowSun0: ld.getUTCDay(),
      na: id.na, nt: id.nt, nal: id.nal
    };
  }).sort((a,b)=>a.date-b.date);
}

function buildGlobalFirstSeen(enriched){
  const firstArtist={}, firstAlbum={}, firstTrack={};
  enriched.forEach(r=>{
    if(!(r.ca in firstArtist)) firstArtist[r.ca]=r;
    // albumKey collapses casing variants and multi-artist soundtracks
    const aKey = albumKey(r);
    if(!(aKey in firstAlbum)) firstAlbum[aKey]=r;
    const tKey = trackKey(r.ca, r.ct);
    if(!(tKey in firstTrack)) firstTrack[tKey]=r;
  });
  return {firstArtist, firstAlbum, firstTrack};
}

// ---------- period indexing ----------
function buildPeriodIndexes(enriched){
  const firstYear = enriched[0].year, lastYear = enriched[enriched.length-1].year;
  const allYears = [];
  for(let y=firstYear;y<=lastYear;y++) allYears.push(String(y));

  const allMonths = [];
  let [my,mm] = enriched[0].monthKey.split('-').map(Number);
  const [ly,lm] = enriched[enriched.length-1].monthKey.split('-').map(Number);
  while(my<ly || (my===ly && mm<=lm)){
    allMonths.push(monthKeyFor(my, mm));
    mm++; if(mm>12){ mm=1; my++; }
  }

  const allWeeks = [];
  let wd = new Date(enriched[0].weekStart+'T00:00:00Z');
  const lastWd = new Date(enriched[enriched.length-1].weekStart+'T00:00:00Z');
  while(wd<=lastWd){
    allWeeks.push(ymd(wd));
    wd = new Date(wd.getTime()+7*MS_PER_DAY);
  }

  return {year:allYears, month:allMonths, week:allWeeks};
}

function periodLabel(type, key){
  if(type==='year') return key;
  if(type==='month'){
    const [y,m] = key.split('-').map(Number);
    const names=['January','February','March','April','May','June','July','August','September','October','November','December'];
    return names[m-1]+' '+y;
  }
  if(type==='week'){
    const start = new Date(key+'T00:00:00Z');
    const end = new Date(start.getTime()+6*MS_PER_DAY);
    const fmt = d => formatUtcDate('dayMonth', d);
    return fmt(start)+' – '+fmt(end)+', '+end.getUTCFullYear();
  }
}

function periodDayCount(type, key){
  if(type==='year'){ const y=Number(key); return isLeapYear(y)?366:365; }
  if(type==='month'){ const [y,m]=key.split('-').map(Number); return new Date(Date.UTC(y,m,0)).getUTCDate(); }
  return 7;
}

function scrobblesInPeriod(enriched, type, key){
  if(!key) return [];
  if(type==='year') return enriched.filter(r=>String(r.year)===key);
  if(type==='month') return enriched.filter(r=>r.monthKey===key);
  return enriched.filter(r=>r.weekStart===key);
}

function prevPeriodKey(type, key){
  if(type==='year') return String(Number(key)-1);
  if(type==='month'){
    let [y,m] = key.split('-').map(Number);
    m--; if(m<1){ m=12; y--; }
    return monthKeyFor(y, m);
  }
  const d = new Date(key+'T00:00:00Z');
  d.setUTCDate(d.getUTCDate()-7);
  return ymd(d);
}

// ---------- shared aggregation building blocks ----------
// Row shapes for the "top" lists, shared by the Overview, Reports and Library.
function topArtistsOf(scrobbles, n){
  return topN(scrobbles, r=>r.ca, n, (k,c)=>({artist:canonicalArtistName(k), count:c}));
}
function topAlbumsOf(scrobbles, n){
  return topN(scrobbles, r=>albumKey(r), n, (k,c)=>{
    const d = albumDisplay(k);
    return { artist: d.artist, album: d.album, key: k, count: c };
  });
}
// albumFallback: optional {trackKey: album}, used when the library has no
// album on file for a track.
function topTracksOf(scrobbles, n, albumFallback){
  return topN(scrobbles, r=>trackKey(r.ca, r.ct), n, (k,c)=>{
    const [artist, track] = splitKey(k);
    const meta = TRACK_META && TRACK_META[normTrackKey(artist, track)];
    return {
      artist: canonicalArtistName(artist),
      track: canonicalTrackName(artist, track),
      album: (meta && meta.album) || (albumFallback && albumFallback[k]) || '',
      count: c
    };
  });
}

function topN(scrobbles, keyFn, n, mapFn){
  const counts = {};
  scrobbles.forEach(r=>{ const k=keyFn(r); tally(counts, k); });
  // Primary: scrobble count desc. Ties: alphabetical by display name
  // (title after ||| for track/album keys, full key for artists).
  return Object.entries(counts).sort((a,b)=>{
    if(b[1] !== a[1]) return b[1]-a[1];
    const nameA = a[0].includes('|||') ? a[0].split('|||').pop() : a[0];
    const nameB = b[0].includes('|||') ? b[0].split('|||').pop() : b[0];
    return String(nameA).localeCompare(String(nameB), undefined, {sensitivity:'base'});
  }).slice(0,n).map(([k,c])=>mapFn(k,c));
}

function weekdayPattern(scrobbles){
  const arr = Array(7).fill(0);
  scrobbles.forEach(r=>{ arr[mondayIndex(r.dowSun0)]++; });
  return arr; // index 0=Mon .. 6=Sun
}

function hourPattern(scrobbles){
  const arr = Array(24).fill(0);
  scrobbles.forEach(r=>{ arr[r.hour]++; });
  return arr;
}

function streakStats(scrobbles){
  const dateSet = new Set(scrobbles.map(r=>r.dateStr));
  const sorted = Array.from(dateSet).sort();
  let longest = sorted.length?1:0, cur=1;
  for(let i=1;i<sorted.length;i++){
    const prev = new Date(sorted[i-1]+'T00:00:00Z');
    const curD = new Date(sorted[i]+'T00:00:00Z');
    const diff = Math.round((curD-prev)/MS_PER_DAY);
    cur = (diff===1) ? cur+1 : 1;
    if(cur>longest) longest = cur;
  }
  return {activeDays: dateSet.size, longestStreak: longest};
}

function busiestDay(scrobbles){
  const counts = {};
  scrobbles.forEach(r=>{ tally(counts, r.dateStr); });
  let best=null;
  Object.entries(counts).forEach(([d,c])=>{ if(!best||c>best[1]) best=[d,c]; });
  return best ? {date:best[0], count:best[1]} : null;
}

function busiestHour(hourArr){
  let bi=0;
  for(let i=1;i<24;i++) if(hourArr[i]>hourArr[bi]) bi=i;
  return {hour:bi, count:hourArr[bi]};
}

// weekdayArr index 0=Mon..6=Sun, matching weekdayPattern()
function busiestWeekday(weekdayArr){
  let bi=0;
  for(let i=1;i<7;i++) if(weekdayArr[i]>weekdayArr[bi]) bi=i;
  return {day:bi, count:weekdayArr[bi]};
}
const WEEKDAY_FULL = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
const WEEKDAY_SHORT = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];

// Shared side panel used next to the listening clock and weekly-scrobbles
// charts: stacked "label caption above bold value" groups (e.g. "Busiest hour"
// / "11 PM", then "Scrobbles in busiest hour" / "99").
function renderChartSideStat(elId, groups){
  const el = document.getElementById(elId);
  if(!el) return;
  el.innerHTML = (groups && groups.length)
    ? groups.map(g => `<div class="cs-group"><div class="cs-label">${g.label}</div><div class="cs-value">${g.value}</div></div>`).join('')
    : `<div class="cs-label">No scrobbles in this period.</div>`;
}

// ---------- breakdown cards shared by the Overview and Reports tabs ----------

// Country map card. Shows it when there are rows; otherwise hides it and, if
// there is a "pending" notice, shows that per `pendingWhenEmpty`
// ('block' | 'none'): the Overview always explains the missing library file,
// the Reports only when the library is actually missing.
function renderCountryBreakdown(o){
  const has = !!(o.rows && o.rows.length);
  setVisible(o.cardId, has);
  if(has) renderCountryMap(o.mapId, o.scope, o.rows, o.total);
  if(o.pendingId) document.getElementById(o.pendingId).style.display = has ? 'none' : o.pendingWhenEmpty;
}

// Decade chart card. `chartKey` is the CHART_REFS slot, so the Overview's and
// the Reports' charts are destroyed independently of each other.
function renderDecadeBreakdown(cardId, canvasId, chartKey, rows, total){
  const has = !!(rows && rows.length);
  setVisible(cardId, has);
  destroyChart(chartKey);
  if(has) CHART_REFS[chartKey] = renderDecadeBarChart(canvasId, rows, total, goToLibraryByDecade);
}

// Element ids of the "Library coverage" and "Listening fingerprint" cards.
const OVERVIEW_RATIO_IDS = {
  ratioCanvas:'musicRatioChart', ratioStats:'musicRatioStats', ratioKey:'musicRatio',
  fingerprintCanvas:'listeningFingerprintChart', fingerprintKey:'listeningFingerprint'
};
const REPORT_RATIO_IDS = {
  ratioCanvas:'reportMusicRatioChart', ratioStats:'reportMusicRatioStats', ratioKey:'reportMusicRatio',
  fingerprintCanvas:'reportListeningFingerprintChart', fingerprintKey:'reportListeningFingerprint'
};

// Library-coverage + listening-fingerprint charts. `cur` and `prev` are
// {counts, known, fingerprint[, label]}; prev is null when there is nothing
// to compare against (the Overview).
function renderRatioAndFingerprint(ids, cur, prev){
  renderMusicRatioChart(ids.ratioCanvas, ids.ratioStats, ids.ratioKey, cur, prev);
  renderListeningFingerprintChart(ids.fingerprintCanvas, ids.fingerprintKey, cur.fingerprint,
    prev ? prev.fingerprint : null, prev ? prev.label : null);
}

// ---------- builders shared by the Overview and Report tabs ----------
// Both tabs show the same kinds of cards, lists and side stats; they differ
// only in the scope of data (all time vs. one period) and in the extra
// "vs. previous period" comparisons the Report tab adds. Keeping the markup
// in one place means the two tabs can't drift apart.

// One stat card. `label` (the line under the value) and `cmp` ({cls, label},
// the Report tab's change badge) are optional.
function statCardHtml(title, value, label, cmp){
  const cmpHtml = cmp ? `<span class="cmp ${cmp.cls}">${cmp.label}</span>` : '';
  const lblHtml = label != null ? `<div class="stat-lbl">${label}</div>` : '';
  return `<div class="stat-card"><h3 class="stat-title">${title}</h3><div class="stat-val">${value}${cmpHtml}</div>${lblHtml}</div>`;
}

// One quick-fact card. `label` adds the Report tab's "vs ..." line.
function factCardHtml(title, value, label){
  const lblHtml = label != null ? `<div class="fact-lbl">${label}</div>` : '';
  return `<div class="fact"><h3 class="stat-title">${title}</h3><div class="fact-num">${value}</div>${lblHtml}</div>`;
}

// Side-stat groups for a "busiest day" (a {date, count}) -- formatDate lets
// the Overview show the full date and the Reports just day/month.
function busiestDaySideStats(day, formatDate){
  return day ? [
    {label:'Busiest day', value: formatDate(day.date)},
    {label:'Scrobbles on busiest day', value: fmtNum(day.count)}
  ] : null;
}

// Side-stat groups for the busiest weekday of a Mon-Sun counts array.
function busiestWeekdaySideStats(weekdayCounts){
  const best = busiestWeekday(weekdayCounts);
  return best.count > 0 ? [
    {label:'Busiest day', value: WEEKDAY_FULL[best.day]},
    {label:'Scrobbles in busiest day', value: fmtNum(best.count)}
  ] : null;
}

// "12 new artists this period · showing top 5 by plays"
function discoveryDescText(noun, newCount, listLength){
  return `${fmtNum(newCount)} new ${noun}${newCount===1?'':'s'} this period` +
    (listLength > DISCOVERY_LIMIT ? ` · showing top ${DISCOVERY_LIMIT} by plays` : '');
}

// How each kind of ranked row reads: title, subtitle and optional third line.
const RANKED_LIST_SPECS = {
  artist: { main: d=>d.artist,                          sub: ()=>'',       detail: null },
  track:  { main: d=>d.track,                           sub: d=>d.artist,  detail: d=>d.album ? formatAlbumTitle(d.artist, d.album) : '' },
  album:  { main: d=>formatAlbumTitle(d.artist, d.album), sub: d=>d.artist, detail: null }
};

// Shared ranked-list renderer used by both the Overview and Report tabs: a
// numbered <li> per item with a rank number, art thumbnail, title/subtitle,
// and a count -- clickable through to the Library tab. How a row reads comes
// from RANKED_LIST_SPECS[itemType] ('artist' | 'album' | 'track').
// opts:
//   empty        message for a single "empty state" row when items is empty
//                (used for the Report tab's discovery lists; the Overview's
//                all-time top-5 lists never pass one, since they should
//                never actually be empty)
//   total        full count behind a truncated list; when greater than
//                items.length, appends a "See all N ... in Library" row --
//                scoped the same way any other click-to-Library link is
//                (goToLibrary(itemType) with no item -- see below)
//   viewAllKind  'discoveries' to make rows/links open the Library's
//                "newly discovered" view
// A third line is always rendered so artist/album/track rows share the same
// height. All names are escaped on the way into the markup.
function renderRankedList(elId, items, itemType, opts){
  const {empty, total, viewAllKind} = opts || {};
  const spec = RANKED_LIST_SPECS[itemType];
  const el = document.getElementById(elId);
  if(!items.length && empty){
    el.innerHTML = `
      <li>
        <span class="rank-num">&nbsp;</span>
        <div class="rank-main">
          <div class="rank-title" style="color:var(--muted-2);">${empty}</div>
          <div class="rank-sub">&nbsp;</div>
          <div class="rank-detail">&nbsp;</div>
        </div>
        <span class="rank-count">&nbsp;</span>
      </li>`;
    return;
  }
  const rowsHtml = items.map((it,i)=>{
    const detail = spec.detail ? (spec.detail(it) || '') : '';
    return `
      <li class="lib-row" data-idx="${i}">
        <span class="rank-num">${pad2(i+1)}</span>
        ${artThumbHtml(itemType, it)}
        <div class="rank-main">
          <div class="rank-title">${esc(spec.main(it))}</div>
          <div class="rank-sub">${esc(spec.sub(it)) || '&nbsp;'}</div>
          <div class="rank-detail">${esc(detail) || '&nbsp;'}</div>
        </div>
        <span class="rank-count">${fmtNum(it.count)}</span>
      </li>`;
  }).join('');
  const fromDiscoveries = viewAllKind === 'discoveries';
  const showViewAll = total != null && total > items.length;
  const viewAllHtml = showViewAll
    ? `<li class="rank-viewall"><span class="rank-viewall-label">See all ${fmtNum(total)} ${fromDiscoveries?'new ':''}${itemType}s in Library →</span></li>`
    : '';
  el.innerHTML = rowsHtml + viewAllHtml;
  bindArtThumbs(el);
  const libOpts = fromDiscoveries ? {discoveries: true} : null;
  el.querySelectorAll('.lib-row').forEach(row=>{
    row.addEventListener('click', ()=> goToLibrary(itemType, items[Number(row.dataset.idx)], libOpts));
  });
  if(showViewAll){
    el.querySelector('.rank-viewall').addEventListener('click', ()=>{
      if(fromDiscoveries) goToLibraryDiscoveries(itemType);
      else goToLibrary(itemType);
    });
  }
}

// The artist / track / album trio of ranked lists, used by both tabs.
//   ids     element id per kind:   {artist, track, album}
//   lists   items per kind:        {artist: [...], track: [...], album: [...]}
//   totals  full count per kind (drives the "See all N" row)
//   opts    {limit, viewAllKind, empty:{artist,track,album}} -- limit slices
//           each list (Report discoveries)
function renderTopMusicLists(ids, lists, totals, opts){
  opts = opts || {};
  ['artist', 'track', 'album'].forEach(kind=>{
    const all = lists[kind];
    renderRankedList(ids[kind], opts.limit ? all.slice(0, opts.limit) : all, kind, {
      total: totals[kind],
      empty: opts.empty && opts.empty[kind],
      viewAllKind: opts.viewAllKind
    });
  });
}

function averageKnownLength(){
  if(!TRACK_META) return 0;
  // Each track is indexed under several name/title forms (aliases), all
  // pointing at one shared meta object, so count each track once.
  const lens = Array.from(new Set(Object.values(TRACK_META))).map(m=>m.length_sec).filter(Boolean);
  if(!lens.length) return 0;
  return lens.reduce((a,b)=>a+b,0)/lens.length;
}

function totalSecondsFor(scrobbles){
  if(!TRACK_META) return null;
  const avgFallback = averageKnownLength();
  let total = 0;
  scrobbles.forEach(r=>{
    const meta = TRACK_META[joinKey(r.na, r.nt)];
    total += (meta && meta.length_sec) ? meta.length_sec : avgFallback;
  });
  return total;
}

// Maps common English country names (MusicBrainz-style, including UK constituent
// countries) to ISO 3166-1 alpha-2 codes, which is what the world map's regions use.
const COUNTRY_NAME_TO_ISO2 = (() => {
  const table = {
    'Afghanistan':'AF','Albania':'AL','Algeria':'DZ','Andorra':'AD','Angola':'AO',
    'Argentina':'AR','Armenia':'AM','Australia':'AU','Austria':'AT','Azerbaijan':'AZ',
    'Bahamas':'BS','Bahrain':'BH','Bangladesh':'BD','Barbados':'BB','Belarus':'BY',
    'Belgium':'BE','Belize':'BZ','Benin':'BJ','Bhutan':'BT','Bolivia':'BO',
    'Bosnia and Herzegovina':'BA','Botswana':'BW','Brazil':'BR','Brunei':'BN',
    'Bulgaria':'BG','Burkina Faso':'BF','Burundi':'BI','Cambodia':'KH','Cameroon':'CM',
    'Canada':'CA','Cape Verde':'CV','Cabo Verde':'CV','Central African Republic':'CF',
    'Chad':'TD','Chile':'CL','China':'CN','Colombia':'CO','Comoros':'KM',
    'Congo':'CG','Republic of the Congo':'CG','Democratic Republic of the Congo':'CD',
    'DR Congo':'CD','Costa Rica':'CR','Croatia':'HR','Cuba':'CU','Cyprus':'CY',
    'Czech Republic':'CZ','Czechia':'CZ','Denmark':'DK','Djibouti':'DJ','Dominica':'DM',
    'Dominican Republic':'DO','Ecuador':'EC','Egypt':'EG','El Salvador':'SV',
    'England':'GB','Equatorial Guinea':'GQ','Eritrea':'ER','Estonia':'EE',
    'Eswatini':'SZ','Swaziland':'SZ','Ethiopia':'ET','Fiji':'FJ','Finland':'FI',
    'France':'FR','Gabon':'GA','Gambia':'GM','Georgia':'GE','Germany':'DE',
    'Ghana':'GH','Greece':'GR','Grenada':'GD','Guatemala':'GT','Guinea':'GN',
    'Guinea-Bissau':'GW','Guyana':'GY','Haiti':'HT','Honduras':'HN','Hong Kong':'HK',
    'Hungary':'HU','Iceland':'IS','India':'IN','Indonesia':'ID','Iran':'IR',
    'Iraq':'IQ','Ireland':'IE','Israel':'IL','Italy':'IT','Ivory Coast':'CI',
    "Cote d'Ivoire":'CI','Jamaica':'JM','Japan':'JP','Jordan':'JO','Kazakhstan':'KZ',
    'Kenya':'KE','Kiribati':'KI','Kosovo':'XK','Kuwait':'KW','Kyrgyzstan':'KG',
    'Laos':'LA','Latvia':'LV','Lebanon':'LB','Lesotho':'LS','Liberia':'LR',
    'Libya':'LY','Liechtenstein':'LI','Lithuania':'LT','Luxembourg':'LU',
    'Madagascar':'MG','Malawi':'MW','Malaysia':'MY','Maldives':'MV','Mali':'ML',
    'Malta':'MT','Mauritania':'MR','Mauritius':'MU','Mexico':'MX','Micronesia':'FM',
    'Moldova':'MD','Monaco':'MC','Mongolia':'MN','Montenegro':'ME','Morocco':'MA',
    'Mozambique':'MZ','Myanmar':'MM','Burma':'MM','Namibia':'NA','Nauru':'NR',
    'Nepal':'NP','Netherlands':'NL','New Zealand':'NZ','Nicaragua':'NI','Niger':'NE',
    'Nigeria':'NG','North Korea':'KP','North Macedonia':'MK','Macedonia':'MK',
    'Northern Ireland':'GB','Norway':'NO','Oman':'OM','Pakistan':'PK','Palau':'PW',
    'Palestine':'PS','Panama':'PA','Papua New Guinea':'PG','Paraguay':'PY',
    'Peru':'PE','Philippines':'PH','Poland':'PL','Portugal':'PT','Puerto Rico':'PR',
    'Qatar':'QA','Romania':'RO','Russia':'RU','Russian Federation':'RU','Rwanda':'RW',
    'Saint Lucia':'LC','Samoa':'WS','San Marino':'SM','Saudi Arabia':'SA',
    'Scotland':'GB','Senegal':'SN','Serbia':'RS','Seychelles':'SC','Sierra Leone':'SL',
    'Singapore':'SG','Slovakia':'SK','Slovenia':'SI','Solomon Islands':'SB',
    'Somalia':'SO','South Africa':'ZA','South Korea':'KR','Korea, South':'KR',
    'South Sudan':'SS','Spain':'ES','Sri Lanka':'LK','Sudan':'SD','Suriname':'SR',
    'Sweden':'SE','Switzerland':'CH','Syria':'SY','Taiwan':'TW','Tajikistan':'TJ',
    'Tanzania':'TZ','Thailand':'TH','Timor-Leste':'TL','Togo':'TG','Tonga':'TO',
    'Trinidad and Tobago':'TT','Tunisia':'TN','Turkey':'TR','Turkmenistan':'TM',
    'Tuvalu':'TV','Uganda':'UG','Ukraine':'UA','United Arab Emirates':'AE',
    'United Kingdom':'GB','UK':'GB','Great Britain':'GB',
    'United States':'US','United States of America':'US','USA':'US','U.S.A.':'US',
    'Uruguay':'UY','Uzbekistan':'UZ','Vanuatu':'VU','Vatican City':'VA',
    'Holy See':'VA','Venezuela':'VE','Vietnam':'VN','Viet Nam':'VN','Wales':'GB',
    'Yemen':'YE','Zambia':'ZM','Zimbabwe':'ZW'
  };
  const lower = {};
  Object.keys(table).forEach(k => { lower[k.toLowerCase()] = table[k]; });
  return lower;
})();

// Canonical display name per ISO2 code, for when several country strings
// (e.g. "England", "Scotland", "United Kingdom") collapse onto the same map region.
const ISO2_TO_DISPLAY_NAME = {
  GB:'United Kingdom', US:'United States', CG:'Republic of the Congo',
  CD:'Democratic Republic of the Congo', CZ:'Czechia', CI:"Cote d'Ivoire",
  KR:'South Korea', KP:'North Korea', MK:'North Macedonia', SZ:'Eswatini',
  MM:'Myanmar', RU:'Russia', VA:'Vatican City', VN:'Vietnam'
};

function isoForCountry(name){
  if(!name) return null;
  return COUNTRY_NAME_TO_ISO2[name.trim().toLowerCase()] || null;
}

// True once library_data.json has loaded; the country, decade and hours stats
// all depend on it.
function hasLibraryData(){ return !!ARTIST_ALIASES; }
// The artist's country string for a normalized artist key (artistMatchKey).
function countryForKey(na){
  const e = ARTIST_ALIASES && ARTIST_ALIASES[na];
  return e ? e.country : undefined;
}

// country of an artist, taken as the first (most specific) semicolon-separated segment
function primaryCountry(countryStr){
  return countryStr.split(';')[0].trim();
}
// True when any segment of the artist's country string (semicolon-separated in
// library_data.json, e.g. "England; United Kingdom") maps to the given ISO2.
function artistMatchesCountryIso(na, iso){
  if(!iso || !hasLibraryData()) return false;
  const country = countryForKey(na);
  if(country === undefined || country === null || country === '') return false;
  return String(country).split(';').some(part => isoForCountry(part.trim()) === iso);
}

// The Canadian-content target line drawn on both Canadian-content charts
// (Overview's year-over-year trend and the Report tab's per-period trend).
const CANADIAN_TARGET_PCT = 35;

// Resolves a scrobble's artist-country string, or null when the artist isn't
// in library_data.json / has no country on file. Every Canadian-content
// helper below funnels its per-scrobble country lookup through this.
function countryOf(r){
  if(!hasLibraryData()) return null;
  const country = countryForKey(r.na);
  return country===undefined ? null : country;
}
function isCanadian(country){ return /canada/i.test(country); }

// Canadian-content stats for a set of scrobbles -- lifetime %, match rate, etc.
function canadianStatsFor(scrobbles){
  if(!hasLibraryData()) return null;
  let matched=0, canCount=0;
  scrobbles.forEach(r=>{
    const country = countryOf(r);
    if(country===null) return;
    matched++;
    if(isCanadian(country)) canCount++;
  });
  return {
    matched, total: scrobbles.length,
    matchRate: scrobbles.length ? matched/scrobbles.length*100 : 0,
    pct: pct1(canCount, matched)
  };
}

// Shared aggregator behind the Canadian-content series below. `buckets` is
// the ordered list of bucket keys to walk and `keyOf(r)` maps a scrobble to
// its bucket key. Buckets with no country-matched scrobbles are dropped, so
// every series is gap-free: the charts use a categorical x-axis, which means
// a skipped bucket simply isn't drawn and the line runs straight through.
// Each row also carries `can` (Canadian scrobbles) alongside `total` so
// tooltips can show the sample size behind a percentage.
function canadianBucketsFor(scrobbles, buckets, keyOf){
  if(!hasLibraryData()) return null;
  const totalByBucket = {}, canByBucket = {};
  scrobbles.forEach(r=>{
    const country = countryOf(r);
    if(country===null) return;
    const k = keyOf(r);
    tally(totalByBucket, k);
    if(isCanadian(country)) tally(canByBucket, k);
  });
  return buckets
    .map(k=>{
      const total = totalByBucket[k]||0, can = canByBucket[k]||0;
      return { key:k, pct: pct1(can, total), total, can };
    })
    .filter(row => row.total > 0);
}

// Overview: one point per calendar quarter, as a trailing 4-quarter pooled
// share (one year) -- the same approach the Report tab uses, just with
// quarters as the buckets. Every quarter from the first to the last scrobble is
// in `buckets`, so `x` (position in that list) gives the chart real spacing.
function canadianQuarterlyFor(scrobbles){
  if(!hasLibraryData() || !scrobbles.length) return null;
  const quarterKey = r=>{
    const m = Number(String(r.monthKey||'').slice(5,7)) || 1;
    return r.year + '-Q' + Math.ceil(m / 3);
  };
  const keys = Array.from(new Set(scrobbles.map(quarterKey))).sort();
  const [y0, q0] = keys[0].split('-Q').map(Number);
  const [y1, q1] = keys[keys.length-1].split('-Q').map(Number);
  const buckets = [];
  for(let y=y0, q=q0; y<y1 || (y===y1 && q<=q1); ){
    buckets.push(y + '-Q' + q);
    if(++q > 4){ q = 1; y++; }
  }
  const rows = canadianRollingFor(scrobbles, buckets, quarterKey, 4).map(row=>{
    const [y, qPart] = row.key.split('-Q');
    return Object.assign(row, { year: Number(y), quarter: Number(qPart) });
  });
  return { buckets, rows };
}

// The last calendar day the dataset covers; Report charts stop here so an
// in-progress week/month isn't drawn out into days that haven't happened.
function lastDataDateStr(){
  return (ENRICHED && ENRICHED.length) ? ENRICHED[ENRICHED.length-1].dateStr : null;
}

// Rolling *pooled* Canadian share over an ordered list of buckets: for each
// bucket, Canadian scrobbles / all matched scrobbles across that bucket and
// the (win-1) before it. Pooling counts (not averaging per-bucket percentages)
// means a quiet bucket can't swing the line. Windows are clipped to the start
// of the list, so nothing from outside the report's own period leaks in.
// A bucket whose whole window has no matched scrobbles is skipped -- that's a
// genuinely empty stretch, and the real-spacing x-axis shows it as distance.
// Each row's `x` is the bucket's position in the full list (days/weeks since
// the period started) and is what the chart places it by.
function canadianRollingFor(scrobbles, buckets, keyOf, win){
  const rows = canadianBucketsFor(scrobbles, buckets, keyOf);
  if(!rows) return null;
  const byKey = {};
  rows.forEach(r=>{ byKey[r.key] = r; });
  const out = [];
  buckets.forEach((k, i)=>{
    let can = 0, total = 0;
    for(let j = Math.max(0, i-win+1); j <= i; j++){
      const r = byKey[buckets[j]];
      if(r){ can += r.can; total += r.total; }
    }
    if(total > 0) out.push({ key:k, x:i, pct: pct1(can, total), total, can });
  });
  return out;
}

// `buckets` clipped to days that exist in the dataset.
function bucketsUpToData(buckets){
  const last = lastDataDateStr();
  return last ? buckets.filter(b => b <= last) : buckets;
}

// The seven calendar dates (YYYY-MM-DD, Mon-Sun) of the week starting on weekKey.
function weekDates(weekKey){
  const start = new Date(weekKey+'T00:00:00Z');
  return Array.from({length:7}, (_,i)=> ymd(new Date(start.getTime() + i*MS_PER_DAY)));
}

// Report tab, Week period: running share through the week (win = 7 days).
// Each day's value is "% Canadian so far this week", ending on the week total.
function canadianDailyFor(scrobbles, weekKey){
  if(!hasLibraryData()) return null;
  const days = weekDates(weekKey);
  const live = bucketsUpToData(days);
  return { buckets: live, rows: canadianRollingFor(scrobbles, live, r => r.dateStr, 7) };
}

// Report tab, Month period: trailing 7-day pooled share, one point per day.
function canadianDailyForMonth(scrobbles, monthKey){
  if(!hasLibraryData()) return null;
  const [y,m] = monthKey.split('-').map(Number);
  const days = Array.from({length:daysInMonth(y, m)}, (_,i)=>
    dayKeyFor(monthKey, i+1)
  );
  const live = bucketsUpToData(days);
  return { buckets: live, rows: canadianRollingFor(scrobbles, live, r => r.dateStr, 7) };
}

// Report tab, Year period: trailing 4-week pooled share, one point per week
// (Monday-start).
function canadianWeeklyForYear(scrobbles, year){
  if(!hasLibraryData()) return null;
  const y = Number(year);
  const weeks = [];
  let wd = new Date(mondayOf(y + '-01-01') + 'T00:00:00Z');
  const lastWd = new Date(mondayOf(y + '-12-31') + 'T00:00:00Z');
  while(wd <= lastWd){
    weeks.push(ymd(wd));
    wd = new Date(wd.getTime() + 7*MS_PER_DAY);
  }
  const live = bucketsUpToData(weeks);
  return { buckets: live, rows: canadianRollingFor(scrobbles, live, r => r.weekStart, 4) };
}

function countryRowsFor(scrobbles){
  if(!hasLibraryData()) return null;
  const totals = {}, byArtist = {}, displayName = {};
  scrobbles.forEach(r=>{
    const country = countryOf(r);
    if(country===null) return;
    const primary = primaryCountry(country);
    const iso = isoForCountry(primary);
    // group by ISO2 code when we recognize the name (so "England"/"Scotland"/
    // "United Kingdom" all collapse into one map region); otherwise fall back
    // to the raw name so unrecognized countries still show up in stats/lists.
    const key = iso || primary;
    tally(totals, key);
    byArtist[key] = byArtist[key] || {};
    tally(byArtist[key], r.ca);
    displayName[key] = iso ? (ISO2_TO_DISPLAY_NAME[iso] || primary) : primary;
  });
  return Object.keys(totals).map(key=>{
    const top = Object.entries(byArtist[key]).sort((a,b)=>b[1]-a[1])[0];
    return {
      country: displayName[key], iso: isoForCountry(displayName[key]),
      count: totals[key], topArtist: canonicalArtistName(top[0]), topArtistCount: top[1]
    };
  }).sort((a,b)=>b.count-a.count);
}

function decadeRowsFor(scrobbles){
  if(!TRACK_META) return null;
  const counts = {};
  const byAlbum = {}; // decade -> albumKey -> scrobble count
  scrobbles.forEach(r=>{
    const meta = TRACK_META[joinKey(r.na, r.nt)];
    if(meta && meta.year){
      const dec = Math.floor(meta.year/10)*10;
      tally(counts, dec);
      const ak = albumKey(r);
      byAlbum[dec] = byAlbum[dec] || {};
      tally(byAlbum[dec], ak);
    }
  });
  return Object.keys(counts).map(Number).sort((a,b)=>a-b).map(dec=>{
    let topKey = null, topCount = -1;
    Object.entries(byAlbum[dec]||{}).forEach(([k,c])=>{
      if(c > topCount){ topCount = c; topKey = k; }
    });
    let topAlbum = null, topArtist = null;
    if(topKey){
      const d = albumDisplay(topKey);
      topAlbum = d.album;
      topArtist = d.artist;
    }
    return {
      decade: dec,
      count: counts[dec],
      topAlbum,
      topArtist,
      topAlbumCount: topCount > 0 ? topCount : null
    };
  });
}
// Scrobble's track release year falls in [decade, decade+9] (from TRACK_META / library_data).
function scrobbleMatchesDecade(r, decade){
  if(decade == null || !TRACK_META) return false;
  const meta = TRACK_META[joinKey(r.na, r.nt)];
  if(!meta || meta.year == null) return false;
  return Math.floor(Number(meta.year)/10)*10 === Number(decade);
}

function computeNew(scrobbles, type, periodType, periodKey){
  const firstMap = type==='artist' ? GLOBAL_FIRST.firstArtist
                  : type==='album'  ? GLOBAL_FIRST.firstAlbum
                  : GLOBAL_FIRST.firstTrack;
  const keyFn = type==='artist' ? r=>r.ca
              : type==='album'  ? r=>albumKey(r)
              : r=>trackKey(r.ca, r.ct);
  const fieldName = periodType==='year' ? 'year' : periodType==='month' ? 'monthKey' : 'weekStart';
  const matchVal = periodType==='year' ? Number(periodKey) : periodKey;

  const counts = {};
  scrobbles.forEach(r=>{ const k=keyFn(r); tally(counts, k); });
  const uniqueKeys = Object.keys(counts);
  const newKeys = uniqueKeys.filter(k=>{
    const first = firstMap[k];
    return first && first[fieldName]===matchVal;
  });
  let topNew = null;
  newKeys.forEach(k=>{ if(!topNew || counts[k]>counts[topNew]) topNew=k; });

  const newItems = newKeys.map(k=>({key:k, count:counts[k]})).sort((a,b)=>b.count-a.count);

  return {
    uniqueCount: uniqueKeys.length,
    newCount: newKeys.length,
    newPct: pct1(newKeys.length, uniqueKeys.length) ?? 0,
    topNew: topNew ? {key:topNew, count:counts[topNew]} : null,
    newItems
  };
}

// turns computeNew()'s flat "artist|||thing" keyed newItems into display-ready rows
// (artist/album/track labels resolved to library_data.json canonical spelling)
function discoveryRows(newResult, type){
  return newResult.newItems.map(it=>{
    if(type==='artist') return {artist: canonicalArtistName(it.key), count:it.count};
    if(type==='album'){
      const d = albumDisplay(it.key);
      return { artist: d.artist, album: d.album, key: it.key, count: it.count };
    }
    const [artist, rest] = splitKey(it.key);
    const meta = TRACK_META && TRACK_META[normTrackKey(artist, rest)];
    return {
      artist: canonicalArtistName(artist),
      track: canonicalTrackName(artist, rest),
      album: (meta && meta.album) || '',
      count: it.count
    };
  });
}

// Stats that mean the same thing for any set of scrobbles (the whole history
// on the Overview, one period on the Reports tab).
function computeScopeStats(scrobbles){
  const weekday = weekdayPattern(scrobbles);
  const hourArr = hourPattern(scrobbles);
  const {activeDays, longestStreak} = streakStats(scrobbles);
  return {
    n: scrobbles.length,
    weekday, hourArr,
    activeDays, longestStreak,
    busiestDay: busiestDay(scrobbles),
    busiestHour: busiestHour(hourArr),
    totalSeconds: totalSecondsFor(scrobbles),
    topArtists: topArtistsOf(scrobbles, TOP_LIST_SIZE),
    topAlbums: topAlbumsOf(scrobbles, TOP_LIST_SIZE),
    topTracks: topTracksOf(scrobbles, TOP_LIST_SIZE),
    countryRows: countryRowsFor(scrobbles),
    canadian: canadianStatsFor(scrobbles),
    decades: decadeRowsFor(scrobbles)
  };
}

// Report-tab stats: the scope stats plus what's new in this period.
function computeStats(scrobbles, periodType, periodKey){
  const newArtists = computeNew(scrobbles,'artist',periodType,periodKey);
  const newAlbums = computeNew(scrobbles,'album',periodType,periodKey);
  const newTracks = computeNew(scrobbles,'track',periodType,periodKey);
  return Object.assign(computeScopeStats(scrobbles), {
    newArtists, newAlbums, newTracks,
    discoveries: {
      artists: discoveryRows(newArtists,'artist'),
      albums: discoveryRows(newAlbums,'album'),
      tracks: discoveryRows(newTracks,'track')
    },
    firstScrobble: scrobbles.length ? scrobbles[0] : null
  });
}

// ---------- heatmap data builders (replace the old sub-period bar chart) ----------
function buildYearHeatmap(year, scrobbles){
  const monthNames = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const matrix = [], cellMeta = [], cellDate = [];
  for(let m=1;m<=12;m++){
    const dim = new Date(Date.UTC(year,m,0)).getUTCDate(); // days in this month
    const row = [], metaRow = [], dateRow = [];
    for(let d=1; d<=31; d++){
      if(d<=dim){
        const iso = dayKeyFor(monthKeyFor(year, m), d);
        row.push(0);
        metaRow.push(fmtDateNice(iso));
        dateRow.push(iso);
      } else {
        row.push(null); // e.g. Feb 30th -- not a real day, render as blank
        metaRow.push(null);
        dateRow.push(null);
      }
    }
    matrix.push(row); cellMeta.push(metaRow); cellDate.push(dateRow);
  }
  scrobbles.forEach(r=>{
    const m = Number(r.monthKey.split('-')[1]);
    const d = Number(r.dateStr.split('-')[2]);
    matrix[m-1][d-1]++;
  });
  return { rowLabels: monthNames, colLabels: Array.from({length:31},(_,i)=>String(i+1)), matrix, cellMeta, cellDate };
}

function buildYearsHeatmap(scrobbles){
  const years = [...new Set(scrobbles.map(r=>r.year))].sort((a,b)=>a-b);
  const yearIndex = new Map(years.map((y,i)=>[y,i]));
  const COLS = 366; // fixed width so every year lines up; non-leap years leave the last column blank

  const matrix = years.map(()=>Array(COLS).fill(null));
  const cellMeta = years.map(()=>Array(COLS).fill(null));
  const cellDate = years.map(()=>Array(COLS).fill(null));
  years.forEach((y,ri)=>{
    const isLeap = (y%4===0 && y%100!==0) || y%400===0;
    const daysInYear = isLeap ? 366 : 365;
    for(let d=0; d<daysInYear; d++){
      const dt = new Date(Date.UTC(y,0,1) + d*MS_PER_DAY);
      const iso = dt.toISOString().slice(0,10);
      matrix[ri][d] = 0;
      cellMeta[ri][d] = fmtDateNice(iso);
      cellDate[ri][d] = iso;
    }
  });

  scrobbles.forEach(r=>{
    const ri = yearIndex.get(r.year);
    const jan1 = Date.UTC(r.year,0,1);
    const dayIdx = Math.round((new Date(r.dateStr+'T00:00:00Z') - jan1) / MS_PER_DAY);
    matrix[ri][dayIdx]++;
  });

  // per-column day-of-year label (1..366)
  const colLabels = Array.from({length: COLS}, (_,d) => String(d+1));

  return { rowLabels: years.map(String), colLabels, matrix, cellMeta, cellDate };
}

// Blends between the colors of two CSS variables (t = 0..1) as a #rrggbb string.
function lerpCssColor(lowVar, highVar, t){
  const low = cssColorRgb(lowVar);
  const high = cssColorRgb(highVar);
  const c = low.map((lo,i)=>Math.round(lo + (high[i]-lo)*t));
  return '#' + c.map(v=>v.toString(16).padStart(2,'0')).join('');
}

function heatmapColor(t){ return lerpCssColor('--color-heatmap-low', '--color-heatmap-high', t); }

// Shared tooltip element reused by every hover surface on the site: heatmap
// cells, the listening clock, the country map (via bindMapTooltips), and
// Chart.js (via chartJsExternalTooltip below) -- all styled through the one
// .chart-tooltip class. Positions itself above the hovered element
// (not the cursor) and fades in/out, matching Chart.js's native tooltip feel.
let SHARED_TOOLTIP_EL = null;
function getSharedTooltip(){
  if(!SHARED_TOOLTIP_EL){
    SHARED_TOOLTIP_EL = document.createElement('div');
    SHARED_TOOLTIP_EL.className = 'chart-tooltip';
    Object.assign(SHARED_TOOLTIP_EL.style, { position:'fixed', pointerEvents:'none', zIndex:'9999' });
    document.body.appendChild(SHARED_TOOLTIP_EL);
  }
  return SHARED_TOOLTIP_EL;
}
// Anchors the tooltip centered above the hovered element's own rect. Good fit
// for simple, geographically-whole shapes (heatmap cells, clock wedges) where
// centering over the element reads better than wherever the cursor happened
// to enter it.
function positionTooltipAtElement(tt, targetEl){
  const r = targetEl.getBoundingClientRect();
  const gap = 10;
  tt.style.left = (r.left + r.width/2) + 'px';
  tt.style.top = (r.top - gap) + 'px';
}
// Anchors the tooltip above the point where the cursor entered the hovered
// shape instead -- needed specifically for the map, where a country's path
// can include disconnected sub-shapes (e.g. the US includes Alaska/Hawaii/
// territories), so its getBoundingClientRect() center can land somewhere on
// the map totally unrelated to the visible landmass actually being hovered.
function positionTooltipAtPoint(tt, x, y){
  const gap = 14;
  tt.style.left = x + 'px';
  tt.style.top = (y - gap) + 'px';
}
function showTooltip(tt){ tt.classList.add('chart-tooltip-visible'); }
function hideTooltip(tt){ tt.classList.remove('chart-tooltip-visible'); }

// Builds the title/body/footer HTML hierarchy shared by every tooltip on the
// site (bold title, secondary body lines at 0.75 opacity, footer at
// 0.6 opacity/12px) from plain content, so call sites describe *what* to show
// rather than hand-rolling the same style strings. title/lines/footer may
// each be a single string or an array of strings; falsy entries are dropped.
function tooltipHtml({title, lines, footer} = {}){
  const titles = ([]).concat(title || []).filter(Boolean);
  const bodyLines = ([]).concat(lines || []).filter(Boolean);
  const footers = ([]).concat(footer || []).filter(Boolean);
  let html = '';
  titles.forEach((t, i) => {
    const mb = (i === titles.length - 1 && (bodyLines.length || footers.length)) ? 'margin-bottom:2px;' : '';
    html += `<div style="font-weight:600;${mb}">${t}</div>`;
  });
  bodyLines.forEach((line, i) => {
    const style = i === 0 ? '' : ' style="opacity:0.75;"';
    html += `<div${style}>${line}</div>`;
  });
  footers.forEach(f => {
    html += `<div style="opacity:0.6;margin-top:4px;font-size:12px;">${f}</div>`;
  });
  return html;
}

// Chart.js → shared .chart-tooltip (title 600, body, secondary @0.75, footer @0.6/12px).
// Same element and hierarchy as country map / heatmap / clock tooltips.
// label callbacks may return a string or string[]; afterLabel/footer feed in the same way.
function chartJsExternalTooltip(context){
  const tt = getSharedTooltip();
  const tip = context.tooltip;
  if(!tip || tip.opacity === 0){
    hideTooltip(tt);
    return;
  }
  const titles = tip.title || [];
  // Flatten body lines; Chart.js stores each callback result as {lines: string[]}
  const bodyLines = (tip.body || []).flatMap(b => b.lines || []).filter(Boolean);
  let footers = (tip.footer || []).filter(Boolean);
  // libraryLink() stashes resolveTarget directly on the chart's canvas
  // element (never on options -- see the warning inside libraryLink()).
  // Auto-append the library footer for any chart wired up that way.
  if(!footers.length && tip.dataPoints && tip.dataPoints.length){
    const resolve = context.chart.canvas && context.chart.canvas._libraryResolveTarget;
    if(typeof resolve === 'function'){
      const dp = tip.dataPoints[0];
      const f = libraryFooter(resolve(dp.datasetIndex, dp.dataIndex));
      if(f) footers = [f];
    }
  }
  if(!titles.length && !bodyLines.length && !footers.length){
    hideTooltip(tt);
    return;
  }
  tt.innerHTML = tooltipHtml({title: titles, lines: bodyLines, footer: footers});
  const rect = context.chart.canvas.getBoundingClientRect();
  positionTooltipAtPoint(tt, rect.left + tip.caretX, rect.top + tip.caretY);
  showTooltip(tt);
}

// Total px height that each heatmap's data rows should add up to, so the year
// grid (12 rows) and month grid (5-6 rows) end up the same overall height even
// though their row counts differ -- this means cell size itself must differ
// between the two (month cells are necessarily bigger squares than year cells).
// The .heatmap-box container is a fixed 280px tall (see CSS) and centers its
// content on both axes, so this picks the largest square cell size that fits
// the grid within the container's *actual measured width* as well as its
// height, then lets the flexbox centering place any leftover space evenly.
const HEATMAP_ROW_LABEL_WIDTH = 52;
const HEATMAP_GAP = 3;
const HEATMAP_FIXED_CELL = 26.75; // used when both axes scroll (years x days) -- see scrollXY

function renderHeatmap(containerId, heat, opts){
  opts = opts || {};
  const el = document.getElementById(containerId);
  if(!el) return;
  const allValues = heat.matrix.flat().filter(v=>v!=null && v>0);
  const max = allValues.length ? Math.max(...allValues) : 0;

  const rows = heat.rowLabels.length;
  const cols = heat.colLabels.length;
  const availW = el.clientWidth || 520;
  const availH = el.clientHeight || 280;

  const maxCellByWidth = Math.floor((availW - HEATMAP_ROW_LABEL_WIDTH - HEATMAP_GAP*cols) / cols);
  let cell;
  if(opts.scrollY){
    // Don't shrink cells to force everything into the visible height -- size
    // purely off the available width (so rows stay a comfortable, consistent
    // size regardless of how many there are) and let the container scroll
    // vertically instead once content overflows it.
    cell = Math.max(8, Math.min(28, maxCellByWidth));
  } else if(opts.scrollXY){
    // Both axes can now overflow (day-columns horizontally, year-rows
    // vertically as more years accumulate), so there's no longer a dimension
    // left to size cells "to fit" -- use a fixed, comfortable cell size and
    // let the container scroll in whichever direction(s) the content exceeds.
    cell = HEATMAP_FIXED_CELL;
  } else {
    // Same fixed cell size as the Overview tab's years-heatmap, so squares
    // read as the same size everywhere on the site. This means the month
    // view (5-6 rows) and year view (12 rows) no longer land on the same
    // *total height* -- each just centers within the fixed-height box instead.
    cell = HEATMAP_FIXED_CELL;
  }

  const rowLabelCls = opts.scrollXY ? ' sticky-left' : '';
  const colLabelRowCls = opts.scrollY ? ' sticky-top' : (opts.scrollXY ? ' sticky-bottom' : '');

  const colLabelsHtml = `<div class="heatmap-row col-label-row${colLabelRowCls}"><div class="heatmap-row-label${rowLabelCls}"></div>` +
    heat.colLabels.map(c=>`<div class="heatmap-col-label">${c}</div>`).join('') + `</div>`;

  const rowsHtml = heat.rowLabels.map((rl,ri)=>{
    const cells = heat.matrix[ri].map((v,ci)=>{
      if(v==null) return `<div class="heatmap-cell empty"></div>`;
      const t = max>0 ? v/max : 0;
      const bg = v===0 ? 'transparent' : heatmapColor(t);
      const date = heat.cellMeta[ri][ci] || '';
      const rawDate = (heat.cellDate && heat.cellDate[ri][ci]) || '';
      return `<div class="heatmap-cell${opts.dateClickable?' clickable':''}" style="background:${bg};" data-date="${date}" data-raw-date="${rawDate}" data-count="${v}"></div>`;
    }).join('');
    return `<div class="heatmap-row data-row"><div class="heatmap-row-label${rowLabelCls}">${rl}</div>${cells}</div>`;
  }).join('');

  // Normally the day/weekday labels sit below the data rows. But once a
  // heatmap scrolls (the years view), a label row that only appears at the
  // very bottom is useless while scrolling through the middle of it -- so
  // put it first and pin it to the top of the scroll area instead.
  el.innerHTML = opts.scrollY
    ? `<div class="heatmap" style="--cell:${cell}px;">${colLabelsHtml}${rowsHtml}</div>`
    : `<div class="heatmap" style="--cell:${cell}px;">${rowsHtml}${colLabelsHtml}</div>`;


  el.querySelectorAll('.heatmap-cell[data-date]').forEach(cell=>{
    libraryLink(cell, {
      resolve(){
        const count = Number(cell.dataset.count);
        return {
          title: cell.dataset.date,
          lines: scrobbleLine(count, opts.totalScrobbles),
          clickTarget: (opts.dateClickable && cell.dataset.rawDate) || null
        };
      },
      position(tt){ positionTooltipAtElement(tt, cell); },
      navigate: goToLibraryScrobblesByDate
    });
  });

  attachCustomScrollbars(el);
}

// ---------- custom heatmap scrollbars ----------
// Firefox only lets CSS pick two scrollbar colours, so instead of fighting the
// native bar we hide it (scrollbar-width:none keeps wheel/touch/keyboard
// scrolling working) and draw our own pill-shaped tracks in a small grid
// wrapper around the .heatmap-box. Because the tracks are real grid cells next
// to the box (not overlays), they never cover the heatmap or its pinned labels.
// Looks identical in every browser; styles live in styles.css (.hm-*).
const HM_SB_INSET = 2;    // px gap between track edge and thumb (matches CSS top/left)
const HM_SB_MIN_THUMB = 28;

function attachCustomScrollbars(box){
  if(!box) return;
  if(box._hmScroll){ box._hmScroll.update(); return; }

  const wrap = document.createElement('div');
  wrap.className = 'hm-wrap';
  box.parentNode.insertBefore(wrap, box);
  wrap.appendChild(box);
  box.classList.add('hm-custom');

  const clamp = (v,lo,hi) => Math.max(lo, Math.min(hi, v));
  const isX = axis => axis === 'x';
  const view  = axis => isX(axis) ? box.clientWidth  : box.clientHeight;
  const total = axis => isX(axis) ? box.scrollWidth  : box.scrollHeight;
  const getScroll = axis => isX(axis) ? box.scrollLeft : box.scrollTop;
  const setScroll = (axis,v) => { if(isX(axis)) box.scrollLeft = v; else box.scrollTop = v; };

  function makeBar(axis){
    const track = document.createElement('div');
    track.className = 'hm-track hm-track-' + axis;
    track.setAttribute('aria-hidden', 'true');
    track.hidden = true;
    const thumb = document.createElement('div');
    thumb.className = 'hm-thumb';
    track.appendChild(thumb);

    // thumb geometry for the current scroll state
    function measure(){
      const trackLen = isX(axis) ? track.clientWidth : track.clientHeight;
      const avail = Math.max(0, trackLen - HM_SB_INSET*2);
      const v = view(axis), t = total(axis);
      const len = clamp(avail * v / Math.max(t,1), Math.min(HM_SB_MIN_THUMB, avail), avail);
      return {avail, len, maxScroll: Math.max(0, t - v)};
    }
    function layout(){
      if(track.hidden) return;
      const m = measure();
      const off = m.maxScroll > 0 ? (getScroll(axis) / m.maxScroll) * (m.avail - m.len) : 0;
      thumb.style[isX(axis) ? 'width' : 'height'] = m.len + 'px';
      thumb.style.transform = isX(axis) ? `translateX(${off}px)` : `translateY(${off}px)`;
    }

    // click the track to jump there; drag anywhere to scrub
    let drag = null;
    track.addEventListener('pointerdown', e => {
      if(e.button !== 0) return;
      e.preventDefault();
      track.setPointerCapture(e.pointerId);
      const m = measure();
      if(e.target !== thumb && m.avail > m.len){
        const rect = track.getBoundingClientRect();
        const p = isX(axis) ? e.clientX - rect.left : e.clientY - rect.top;
        const ratio = clamp((p - HM_SB_INSET - m.len/2) / (m.avail - m.len), 0, 1);
        setScroll(axis, ratio * m.maxScroll);
      }
      drag = {start: isX(axis) ? e.clientX : e.clientY, scroll: getScroll(axis), m: measure()};
      track.classList.add('dragging');
    });
    track.addEventListener('pointermove', e => {
      if(!drag || drag.m.avail <= drag.m.len) return;
      const delta = (isX(axis) ? e.clientX : e.clientY) - drag.start;
      setScroll(axis, drag.scroll + delta * (drag.m.maxScroll / (drag.m.avail - drag.m.len)));
    });
    const endDrag = () => { drag = null; track.classList.remove('dragging'); };
    track.addEventListener('pointerup', endDrag);
    track.addEventListener('pointercancel', endDrag);

    return {track, layout};
  }

  const barX = makeBar('x'), barY = makeBar('y');
  wrap.append(barX.track, barY.track);

  function update(){
    if(!box.clientWidth || !box.clientHeight) return; // tab hidden; the ResizeObserver re-fires when shown
    const cs = getComputedStyle(box);
    const canX = cs.overflowX === 'auto' || cs.overflowX === 'scroll';
    const canY = cs.overflowY === 'auto' || cs.overflowY === 'scroll';
    barX.track.hidden = !(canX && box.scrollWidth  > box.clientWidth  + 1);
    barY.track.hidden = !(canY && box.scrollHeight > box.clientHeight + 1);
    barX.layout();
    barY.layout();
  }

  let raf = 0;
  const schedule = () => { if(!raf) raf = requestAnimationFrame(() => { raf = 0; update(); }); };
  box.addEventListener('scroll', () => { barX.layout(); barY.layout(); }, {passive:true});
  new ResizeObserver(schedule).observe(box);
  new MutationObserver(schedule).observe(box, {childList:true}); // heatmap re-rendered / swapped for a chart

  box._hmScroll = {update};
  update();
}

// ---------- listening clock (radial 24-hour bar chart) ----------
// angleDeg: 0 = 12 o'clock (top), increases clockwise, matching a real clock face.
function polarPoint(cx,cy,r,angleDeg){
  const rad = angleDeg * Math.PI/180;
  return { x: cx + r*Math.sin(rad), y: cy - r*Math.cos(rad) };
}
function annularSectorPath(cx,cy,rInner,rOuter,a0,a1){
  const p1 = polarPoint(cx,cy,rOuter,a0), p2 = polarPoint(cx,cy,rOuter,a1);
  const p3 = polarPoint(cx,cy,rInner,a1), p4 = polarPoint(cx,cy,rInner,a0);
  return `M ${p1.x.toFixed(2)} ${p1.y.toFixed(2)} A ${rOuter} ${rOuter} 0 0 1 ${p2.x.toFixed(2)} ${p2.y.toFixed(2)} `+
         `L ${p3.x.toFixed(2)} ${p3.y.toFixed(2)} A ${rInner} ${rInner} 0 0 0 ${p4.x.toFixed(2)} ${p4.y.toFixed(2)} Z`;
}
// full "12 AM".."11 PM" labels -- all 24 hours, AM/PM instead of 0-23
function clockLabel(h){
  const hh = (h%12===0?12:h%12);
  return hh + ' ' + (h<12?'AM':'PM');
}

function renderListeningClock(containerId, statElId, hourCounts){
  const el = document.getElementById(containerId);
  if(!el) return;

  const size = 320, cx = size/2, cy = size/2;
  const rInner = 34, rOuterMax = 118, labelR = 140;
  const gapDeg = 1.6;
  const max = Math.max(1, ...hourCounts);

  let bars = '', labels = '';
  for(let h=0; h<24; h++){
    const center = h*15;
    const v = hourCounts[h] || 0;
    const rOuter = rInner + (v/max) * (rOuterMax - rInner);
    const fill = v>0 ? cssColor('--color-listening-clock-bars') : cssColor('--color-listening-clock-empty');
    const path = annularSectorPath(cx,cy, rInner, Math.max(rInner+2, rOuter), center-7.5+gapDeg/2, center+7.5-gapDeg/2);
    bars += `<path class="clock-bar" d="${path}" fill="${fill}" data-hour="${h}" data-count="${v}"></path>`;

    const lp = polarPoint(cx,cy,labelR,center);
    let anchor = 'middle';
    if(center>10 && center<170) anchor = 'start';
    else if(center>190 && center<350) anchor = 'end';
    labels += `<text x="${lp.x.toFixed(1)}" y="${lp.y.toFixed(1)}" text-anchor="${anchor}" dominant-baseline="middle" class="clock-label">${clockLabel(h)}</text>`;
  }

  el.innerHTML = `<svg viewBox="0 0 ${size} ${size}" width="100%" height="100%" class="clock-svg">`+
    `<circle cx="${cx}" cy="${cy}" r="${rInner}" fill="none" stroke="${cssColor('--color-listening-clock-ring')}" stroke-width="1"></circle>`+
    `<circle cx="${cx}" cy="${cy}" r="${rOuterMax}" fill="none" stroke="${cssColor('--color-listening-clock-ring')}" stroke-width="1" stroke-dasharray="2,3"></circle>`+
    bars + labels + `</svg>`;

  const clockTotal = hourCounts.reduce((a,b)=>a+b, 0);
  el.querySelectorAll('.clock-bar').forEach(bar=>{
    // Wedges are angled — AABB can extend past the shape, so anchor to the
    // cursor entry point (same as the map), not the element rect.
    libraryLink(bar, {
      resolve(){
        const h = Number(bar.dataset.hour), count = Number(bar.dataset.count);
        return {
          title: clockLabel(h),
          lines: scrobbleLine(count, clockTotal),
          clickTarget: null
        };
      },
      position(tt, evt){ positionTooltipAtPoint(tt, evt.clientX, evt.clientY); }
    });
  });

  const best = busiestHour(hourCounts);
  renderChartSideStat(statElId, best.count>0 ? [
    {label:'Busiest hour', value:clockLabel(best.hour)},
    {label:'Scrobbles in busiest hour', value:fmtNum(best.count)}
  ] : null);
}



// percentage-point difference between two already-percentage values (e.g. 32% -> 38% is "+6.0pp")
function ppChange(curPct, prevPct){
  if(prevPct==null || curPct==null) return {label:'—', cls:''};
  const diff = round1(curPct-prevPct);
  const sign = diff>0 ? '+' : '';
  return {label: sign+diff+'%', cls: diff>0?'up':(diff<0?'down':'')};
}

function pctChange(curVal, prevVal){
  if(prevVal===0) return curVal>0 ? {label:'new', cls:'up'} : {label:'—', cls:''};
  const p = Math.round((curVal-prevVal)/prevVal*1000)/10;
  const sign = p>0 ? '+' : '';
  return {label: sign+p+'%', cls: p>0?'up':(p<0?'down':'')};
}
// Same up/down badge as pctChange, but shows the raw difference instead of a
// percentage -- used for small counts (streak days, busiest-day scrobbles)
// where a percentage swing is noisier than just "how many more/fewer".
function absChange(curVal, prevVal){
  if(prevVal==null) return {label:'—', cls:''};
  if(prevVal===0) return curVal>0 ? {label:'new', cls:'up'} : {label:'—', cls:''};
  const d = curVal - prevVal;
  const sign = d>0 ? '+' : '';
  return {label: sign+d, cls: d>0?'up':(d<0?'down':'')};
}

// ============================================================
// OVERVIEW TAB
// ============================================================
// Everything the Overview tab shows, computed from the full history: totals,
// top-5 lists, per-year discoveries, hour/weekday patterns, country and decade
// breakdowns and the Canadian-content series. Pure data -- nothing is drawn
// here (the Reports tab does the same with computeStats).
function computeOverviewData(){
  const s = ENRICHED;
  const n = s.length;
  const lastMs = s[n-1].date;
  const firstDay = s[0].dateStr, lastDay = s[n-1].dateStr;
  const spanDays = Math.round((Date.parse(lastDay+'T00:00:00Z') - Date.parse(firstDay+'T00:00:00Z'))/MS_PER_DAY);

  // Everything that is computed the same way for any set of scrobbles (top
  // lists, hour/weekday patterns, streaks, hours, country/decade rows, busiest
  // day, Canadian share) comes from computeScopeStats, as on the Reports tab.
  const all = computeScopeStats(s);

  // Unique counts. Artists are matched on the raw name here, as the Overview
  // has always done.
  const uniqueArtists = new Set(s.map(r=>r.ca)).size;
  const uniqueAlbums = new Set(s.map(r=>albumKey(r))).size;
  const uniqueTracks = new Set(s.map(r=>trackKey(r.ca, r.ct))).size;

  const yearCounts = {};
  s.forEach(r=>{ tally(yearCounts, r.year); });
  const yearly = Object.keys(yearCounts).map(Number).sort((a,b)=>a-b).map(y=>({year:y,count:yearCounts[y]}));

  const hourOfDay = all.hourArr.map((count,hour)=>({hour,count}));
  const dayOfWeek = WEEKDAY_FULL.map((d,i)=>({day:d, count:all.weekday[i]}));

  // Mirrors the Report tab's Discoveries lists (new artists/albums/tracks),
  // just bucketed by year and rendered as a grouped bar chart instead of lists.
  const discoveryArtistsByYear = {}, discoveryAlbumsByYear = {}, discoveryTracksByYear = {};
  Object.values(GLOBAL_FIRST.firstArtist).forEach(r=>{ tally(discoveryArtistsByYear, r.year); });
  Object.values(GLOBAL_FIRST.firstAlbum).forEach(r=>{ tally(discoveryAlbumsByYear, r.year); });
  Object.values(GLOBAL_FIRST.firstTrack).forEach(r=>{ tally(discoveryTracksByYear, r.year); });
  // Walk the full continuous year range (not just years that show up in each
  // map) so a year with, say, no brand-new albums still gets a zero-height
  // bar instead of the three series silently drifting out of alignment.
  const discovery = PERIOD_INDEXES.year.map(y=>({
    year: y,
    artists: discoveryArtistsByYear[y]||0,
    albums: discoveryAlbumsByYear[y]||0,
    tracks: discoveryTracksByYear[y]||0
  }));

  const totalSeconds = all.totalSeconds;
  const totalHours = totalSeconds != null ? round1(totalSeconds/3600) : null;
  const decade = all.decades ? all.decades.filter(d=>d.count>5) : null;

  let canData = null;
  if(hasLibraryData()){
    const canLifetime = all.canadian;
    const cutoff30 = lastMs - 30*MS_PER_DAY;
    const canRecent = canadianStatsFor(s.filter(r=>r.date>=cutoff30));
    const quarterlyCanadian = canadianQuarterlyFor(s);
    canData = {
      lifetimePct: canLifetime.pct, matchRate: canLifetime.matchRate,
      recentPct: canRecent.pct, quarterlyCanadian
    };
  }

  return {
    total_scrobbles:n, unique_artists:uniqueArtists, unique_albums:uniqueAlbums, unique_tracks:uniqueTracks,
    first_date: firstDay,
    last_date: lastDay, span_days: spanDays, active_days: all.activeDays,
    longest_streak: all.longestStreak, yearly, top_artists: all.topArtists, top_tracks: all.topTracks,
    top_albums: all.topAlbums, hour_of_day: hourOfDay, day_of_week: dayOfWeek, discovery,
    country_rows: all.countryRows, total_hours: totalHours, total_seconds: totalSeconds,
    busiest_day: all.busiestDay, decade, can: canData
  };
}

function setChartDefaults(){
  Chart.defaults.color = cssColor('--color-chart-ticks');
  Chart.defaults.font.family = "'Work Sans', sans-serif";
  Chart.defaults.font.size = 11.5;
  Chart.defaults.borderColor = cssColor('--color-chart-border');

  // Match Chart.js tooltips to our custom hover tooltips (heatmap/clock/map,
  // styled via .chart-tooltip) rather than Chart.js's generic black default.
  // Content still comes from per-chart tooltip.callbacks; rendering uses the
  // shared .chart-tooltip element so every chart matches map/heatmap/clock.
  Chart.defaults.plugins.tooltip.enabled = false;
  Chart.defaults.plugins.tooltip.external = chartJsExternalTooltip;
  Chart.defaults.plugins.tooltip.displayColors = false;
}

function renderOverviewHero(DATA){
  document.getElementById('heroScrobbles').textContent = fmtNum(DATA.total_scrobbles);
  const years = (DATA.span_days/365.25).toFixed(1);
  document.getElementById('heroSpan').textContent = years + ' years';
  document.getElementById('heroDates').textContent = DATA.first_date + ' to ' + DATA.last_date;

  const heroHoursEl = document.getElementById('heroHours');
  const heroEyebrow = heroHoursEl.nextElementSibling;
  if(DATA.total_hours != null){
    heroHoursEl.textContent = fmtNum(Math.round(DATA.total_hours));
  } else {
    heroHoursEl.textContent = fmtNum(DATA.total_scrobbles);
    if(heroEyebrow) heroEyebrow.textContent = 'scrobbles logged';
  }
}

function renderOverviewStats(DATA){
  const stats = [
    [fmtNum(DATA.total_scrobbles), 'scrobbles'],
    [fmtNum(DATA.unique_artists), 'artists'],
    [fmtNum(DATA.unique_albums), 'albums'],
    [fmtNum(DATA.unique_tracks), 'tracks'],
  ];
  if(DATA.can && DATA.can.lifetimePct!=null){
    stats.push([DATA.can.lifetimePct+'%', 'Canadian']);
  }
  document.getElementById('statGrid').innerHTML = stats.map(s =>
    statCardHtml(s[1], s[0], 'all time')
  ).join('');

  const avgPerDayAll = round1(DATA.total_scrobbles/DATA.span_days);
  const factsAll = [
    [fmtDurationWords(DATA.total_seconds), 'Listening time'],
    [avgPerDayAll + ' /day', 'Average scrobbles'],
    [DATA.longest_streak + ' day' + (DATA.longest_streak===1?'':'s') + ' in a row', 'Longest streak']
  ];
  document.getElementById('factGrid').innerHTML = factsAll.map(f=>
    factCardHtml(f[1], f[0])
  ).join('');
}

function renderOverviewCanadian(DATA){
  // Canadian content by quarter (Overview): trailing 4-quarter pooled share,
  // placed by real quarter spacing (same approach as the Report charts).
  const canSeries = DATA.can && DATA.can.quarterlyCanadian;
  if(canSeries && canSeries.rows.length){
    setVisible('canChartCard', true);
    const qRows = canSeries.rows, qBuckets = canSeries.buckets;
    // A tick at each January (every other one on a long history); the label
    // is the year.
    const yearsSpan = qRows[qRows.length-1].year - qRows[0].year;
    const yearStep = yearsSpan > 14 ? 2 : 1;
    const firstYear = Number(qBuckets[0].split('-Q')[0]);
    const tickValues = [];
    qBuckets.forEach((k, i) => {
      const [y, qn] = k.split('-Q').map(Number);
      if(qn === 1 && (y - firstYear) % yearStep === 0) tickValues.push(i);
    });
    const ovBounds = canadianXBounds(qRows.map(d=>d.x));
    destroyChart('can');
    CHART_REFS.can = buildCanadianLineChart('canChart', null,
      qRows.map(d=>d.pct),
      c => {
        const row = qRows[c.dataIndex];
        return `${row.pct}% Canadian (${fmtNum(row.can)} of ${fmtNum(row.total)} scrobbles, trailing 4 quarters)`;
      },
      {
        xs: qRows.map(d=>d.x),
        xMin: ovBounds.xMin, xMax: ovBounds.xMax,
        xTickValues: tickValues.filter(v => v >= ovBounds.xMin && v <= ovBounds.xMax),
        xLabelFn: i => qBuckets[i] ? qBuckets[i].split('-Q')[0] : '',
        titleFn: items => { const row = qRows[items[0].dataIndex]; return `${row.year} Q${row.quarter}`; }
      });
    const co = document.getElementById('canCallout');
    setVisible(co, true);
    co.innerHTML = `Lifetime average sits at <b>${DATA.can.lifetimePct}%</b> Canadian. Last 30 days: <b>${DATA.can.recentPct!=null ? DATA.can.recentPct+'%' : '—'}</b>. Chart shows a trailing 4-quarter share.`;
  }
}

function renderOverviewClockAndWeekday(DATA){
  renderListeningClock('hourChart', 'hourChartBusiest', DATA.hour_of_day.map(d=>d.count));

  new Chart(document.getElementById('dowChart'), {
    type:'bar',
    data:{ labels: DATA.day_of_week.map(d=>d.day.slice(0,3)),
      datasets:[{ data: DATA.day_of_week.map(d=>d.count), backgroundColor: cssColor('--color-weekly-scrobble-bars'), borderRadius:3, barPercentage:0.6 }] },
    options:{ responsive:true, maintainAspectRatio:false,
      plugins:{ legend:{display:false}, tooltip:{ callbacks:{
        label: c => scrobbleLine(c.parsed.y, DATA.total_scrobbles)
      } } },
      scales:{ x:{ grid:{display:false} }, y:{ grid:{color:cssColor('--color-chart-grid')} } } }
  });
  renderChartSideStat('dowChartBusiest', busiestWeekdaySideStats(DATA.day_of_week.map(d=>d.count)));
}

function renderOverviewDiscoveryChart(DATA){
  const discoveryCanvas = document.getElementById('discoveryChart');
  // datasetIndex 0/1/2 = artists/albums/tracks (same order as the datasets
  // below); index = position along the year axis. Navigates into the Library
  // pre-filtered to "newly discovered" for that item type, scoped to that year.
  const discoveryItemTypes = ['artist','album','track'];
  const discoveryLink = libraryLink(discoveryCanvas, {
    resolveTarget: (datasetIndex, index) => {
      const row = DATA.discovery[index];
      return row ? { itemType: discoveryItemTypes[datasetIndex], year: row.year } : null;
    },
    navigate: goToLibraryDiscoveriesByYear
  });
  new Chart(discoveryCanvas, {
    type:'bar',
    data:{ labels: DATA.discovery.map(d=>d.year),
      datasets:[
        { label:'New artists', data: DATA.discovery.map(d=>d.artists), backgroundColor: cssColor('--color-discovery-artists'), borderRadius:2, barPercentage:0.8, categoryPercentage:0.8 },
        { label:'New albums', data: DATA.discovery.map(d=>d.albums), backgroundColor: cssColor('--color-discovery-albums'), borderRadius:2, barPercentage:0.8, categoryPercentage:0.8 },
        { label:'New tracks', data: DATA.discovery.map(d=>d.tracks), backgroundColor: cssColor('--color-discovery-tracks'), borderRadius:2, barPercentage:0.8, categoryPercentage:0.8 }
      ] },
    options:{ responsive:true, maintainAspectRatio:false,
      plugins:{ legend:{display:true, labels:{boxWidth:12, boxHeight:12}}, tooltip:{ callbacks:{
        label: c => `${fmtNum(c.parsed.y)} ${c.dataset.label.toLowerCase()}`
      } } },
      scales:{ x:{ grid:{display:false} }, y:{ grid:{color:cssColor('--color-chart-grid')} } },
      onClick: discoveryLink.onClick,
      onHover: discoveryLink.onHover }
  });
}

function renderOverviewContent(DATA){
  setChartDefaults();
  renderOverviewHero(DATA);
  renderOverviewStats(DATA);

  renderHeatmap('yearsHeatmap', buildYearsHeatmap(ENRICHED), {scrollXY:true, dateClickable:true, totalScrobbles: DATA.total_scrobbles});
  renderChartSideStat('yearsHeatmapBusiest', busiestDaySideStats(DATA.busiest_day, fmtDateNice));

  renderOverviewCanadian(DATA);

  renderCountryBreakdown({
    cardId:'countryMapCard', mapId:'countryMap', scope:'overview',
    rows: DATA.country_rows, total: DATA.total_scrobbles,
    pendingId:'countryPendingNotice', pendingWhenEmpty:'block'
  });
  renderDecadeBreakdown('decadeChartCard', 'decadeChart', 'overviewDecade', DATA.decade, DATA.total_scrobbles);
  renderRatioAndFingerprint(OVERVIEW_RATIO_IDS, {
    counts: { tracks: DATA.unique_tracks, albums: DATA.unique_albums, artists: DATA.unique_artists },
    known: knownCatalogCounts(null),
    fingerprint: computeListeningFingerprint(ENRICHED, DATA.span_days || 1, DATA.active_days || 0, null)
  }, null);

  renderTopMusicLists(
    { artist:'artistList', track:'trackList', album:'albumList' },
    { artist: DATA.top_artists, track: DATA.top_tracks, album: DATA.top_albums },
    { artist: DATA.unique_artists, track: DATA.unique_tracks, album: DATA.unique_albums }
  );

  renderOverviewClockAndWeekday(DATA);
  renderOverviewDiscoveryChart(DATA);
}

// ============================================================
// TABS
// ============================================================
function initTabs(){
  document.querySelectorAll('.tab-btn').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const tab = btn.dataset.tab;
      setVisible('tab-overview', tab==='overview');
      setVisible('tab-report', tab==='report');
      setVisible('tab-library', tab==='library');
      document.querySelectorAll('.tab-btn').forEach(b=>b.classList.toggle('active', b===btn));

      if(tab !== 'library') resetLibraryFilters();

      if(tab==='report'){
        renderReport();
      } else if(tab==='library'){
        renderLibraryTab();
      } else if(MAP_REFS['overview']){
        MAP_REFS['overview'].updateSize();
      }

      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });
}


// ============================================================
// REPORT TAB
// ============================================================
// Steps STATE.reportKey by `delta` positions within the current report
// type's period list (prev = -1, next = +1), clamped to the list's bounds.
// Shared by the periodPrev/periodNext buttons so they can't drift apart on
// how a step is resolved.
function stepPeriod(delta){
  const list = PERIOD_INDEXES[STATE.reportType];
  const i = list.indexOf(STATE.reportKey);
  if(i < 0) return; // current period not found in list (shouldn't normally happen)
  const next = i + delta;
  if(next < 0 || next >= list.length) return;
  STATE.reportKey = list[next];
  document.getElementById('periodSelect').value = STATE.reportKey;
  renderReport();
}

function initReportControls(){
  STATE.reportType = 'year';
  STATE.reportKey = PERIOD_INDEXES.year[PERIOD_INDEXES.year.length-1];

  document.querySelectorAll('.seg-btn[data-type]').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      document.querySelectorAll('.seg-btn[data-type]').forEach(b=>b.classList.toggle('active', b===btn));
      STATE.reportType = btn.dataset.type;
      const list = PERIOD_INDEXES[STATE.reportType];
      STATE.reportKey = list[list.length-1];
      populatePeriodSelect();
      renderReport();
    });
  });

  document.getElementById('periodSelect').addEventListener('change', e=>{
    STATE.reportKey = e.target.value;
    renderReport();
  });

  document.getElementById('periodPrev').addEventListener('click', ()=> stepPeriod(-1));
  document.getElementById('periodNext').addEventListener('click', ()=> stepPeriod(1));

  populatePeriodSelect();
}

function populatePeriodSelect(){
  const sel = document.getElementById('periodSelect');
  const list = PERIOD_INDEXES[STATE.reportType];
  sel.innerHTML = list.map(k=>`<option value="${k}">${periodLabel(STATE.reportType,k)}</option>`).join('');
  sel.value = STATE.reportKey;
}

function destroyChart(key){
  if(CHART_REFS[key]){ CHART_REFS[key].destroy(); CHART_REFS[key]=null; }
}

function uniqueEntityCounts(scrobbles){
  const artists = new Set(), albums = new Set(), tracks = new Set();
  (scrobbles||[]).forEach(r=>{
    artists.add(r.na);
    albums.add(albumKey(r));
    tracks.add(trackKey(r.ca, r.ct));
  });
  return { tracks: tracks.size, albums: albums.size, artists: artists.size };
}

function periodLabelShort(type, key){
  if(!key) return '';
  if(type==='year') return String(key);
  if(type==='month'){
    const [y,m] = key.split('-').map(Number);
    const names = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    return names[m-1]+' '+y;
  }
  if(type==='week'){
    const start = new Date(key+'T00:00:00Z');
    return formatUtcDate('nice', start);
  }
  return String(key);
}

function periodDateBounds(type, key){
  if(!key) return null;
  if(type==='year') return { from: key+'-01-01', to: key+'-12-31' };
  if(type==='month'){
    const [y,m] = key.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return { from: key+'-01', to: dayKeyFor(key, last) };
  }
  if(type==='week'){
    const endMs = Date.parse(key+'T00:00:00Z') + 6*MS_PER_DAY;
    const end = new Date(endMs);
    const to = ymd(end);
    return { from: key, to };
  }
  return null;
}

function knownCatalogCounts(asOfDateStr){
  const empty = { tracks: 0, albums: 0, artists: 0 };
  if(!GLOBAL_FIRST) return empty;
  const ok = (dateStr) => !asOfDateStr || (dateStr && dateStr <= asOfDateStr);
  let artists = 0, albums = 0, tracks = 0;
  Object.values(GLOBAL_FIRST.firstArtist||{}).forEach(r=>{ if(ok(r.dateStr)) artists++; });
  Object.values(GLOBAL_FIRST.firstAlbum||{}).forEach(r=>{ if(ok(r.dateStr)) albums++; });
  Object.values(GLOBAL_FIRST.firstTrack||{}).forEach(r=>{ if(ok(r.dateStr)) tracks++; });
  return { tracks, albums, artists };
}

function coveragePct(played, knownN){
  if(!knownN || knownN <= 0) return null;
  return Math.round(Math.min(1, played / knownN) * 1000) / 10;
}

function normalizedEntropy(counts, total){
  const keys = Object.keys(counts);
  if(keys.length < 2 || !total) return 0;
  let entropy = 0;
  keys.forEach(k=>{ const p = counts[k] / total; entropy -= p * Math.log(p); });
  const maxEntropy = Math.log(keys.length);
  return maxEntropy > 0 ? Math.min(1, entropy / maxEntropy) : 0;
}

// Rank-weight every artist by cumulative plays through asOfDateStr (null = all time).
// Weights fall off logarithmically with rank, scaled to library size N:
// rank 1 → 1, rank k → 1 - ln(k)/ln(N), last-ranked artist → 0. No hard top-N
// cutoff: favourites are global-as-of-period-end, not "most played this
// week/month/year".
function artistRankWeightsAsOf(asOfDateStr){
  const counts = {};
  (ENRICHED||[]).forEach(r=>{
    if(asOfDateStr && r.dateStr && r.dateStr > asOfDateStr) return;
    tally(counts, r.ca);
  });
  const ranked = Object.keys(counts).sort((a,b)=>counts[b]-counts[a]);
  const N = ranked.length;
  const weights = {};
  ranked.forEach((artist, i)=>{
    weights[artist] = N > 1 ? 1 - Math.log(i + 1) / Math.log(N) : 1;
  });
  return weights;
}

// The listening fingerprint: five axes, each 0..1, each computed by its own
// helper below. No axis is "the" fingerprint -- it is the five together.
//   consistency   share of the period's days that had any listening
//   discovery     share of plays that were a first-ever artist/album/track
//   variance      how evenly plays spread across artists, albums, tracks,
//                 countries and release years
//   concentration how high-ranked (all-time) the artists played are
//   replay        share of plays that were repeats of a track
function computeListeningFingerprint(s, spanDays, activeDays, dateBounds){
  const list = s || [];
  const n = list.length || 1;
  // Per-track play counts: variance spreads over them, and discovery and
  // replay both need the number of distinct tracks.
  const trackCounts = {};
  list.forEach(r=>tally(trackCounts, trackKey(r.ca, r.ct)));
  const uniqueTracks = Object.keys(trackCounts).length || 1;
  return {
    consistency: fingerprintConsistency(spanDays, activeDays),
    discovery: fingerprintDiscovery(list, n, uniqueTracks, dateBounds),
    variance: fingerprintVariance(list, n, trackCounts),
    concentration: fingerprintConcentration(list, n, dateBounds),
    replay: fingerprintReplay(n, uniqueTracks)
  };
}

// Consistency: the share of days in the period that had any listening.
function fingerprintConsistency(spanDays, activeDays){
  return spanDays > 0 ? Math.min(1, activeDays / spanDays) : 0;
}

// Variance: the average of how evenly plays are spread across artists,
// albums, tracks and countries -- plus release years when the library knows
// them. Scrobbles without a release year are left out of the year signal,
// and if none have one (no library file) the axis is just the other four.
function fingerprintVariance(list, n, trackCounts){
  const artistCounts = {}, albumCounts = {}, countryCounts = {}, yearCounts = {};
  let yearTotal = 0;
  list.forEach(r=>{
    tally(artistCounts, r.ca);
    tally(albumCounts, albumKey(r));

    // Release year, where the library knows it (same lookup the decade stats use).
    const meta = TRACK_META && TRACK_META[joinKey(r.na, r.nt)];
    if(meta && meta.year){
      tally(yearCounts, Number(meta.year));
      yearTotal++;
    }

    // An artist's country string can list several ("England; United Kingdom").
    const country = countryOf(r);
    if(country){
      String(country).split(';').forEach(part=>{
        const c = part.trim();
        if(c) tally(countryCounts, c);
      });
    } else {
      tally(countryCounts, 'Unknown');
    }
  });
  const countryTotal = Object.values(countryCounts).reduce((a,b)=>a+b, 0) || n;
  const spread = [
    normalizedEntropy(artistCounts, n),
    normalizedEntropy(albumCounts, n),
    normalizedEntropy(trackCounts, n),
    normalizedEntropy(countryCounts, countryTotal)
  ];
  if(yearTotal > 0) spread.push(normalizedEntropy(yearCounts, yearTotal));
  return spread.reduce((a, b) => a + b, 0) / spread.length;
}

// Replay: the share of plays that were repeats of a track already played.
function fingerprintReplay(n, uniqueTracks){
  return Math.min(1, Math.max(0, (n - uniqueTracks) / n));
}

// Discovery: with a period, the share of plays that were the first-ever play
// of a track, album or artist in that period; without one (all time), the
// share of plays that are distinct tracks.
function fingerprintDiscovery(list, n, uniqueTracks, dateBounds){
  if(!(dateBounds && GLOBAL_FIRST)) return Math.min(1, uniqueTracks / n);
  const {from, to} = dateBounds;
  const inBounds = (dateStr) => dateStr && (!from || dateStr >= from) && (!to || dateStr <= to);
  let discoveryPlays = 0;
  list.forEach(r=>{
    const tFirst = GLOBAL_FIRST.firstTrack[trackKey(r.ca, r.ct)];
    const alFirst = GLOBAL_FIRST.firstAlbum[albumKey(r)];
    const aFirst = GLOBAL_FIRST.firstArtist[r.ca];
    if((tFirst && inBounds(tFirst.dateStr)) ||
       (alFirst && inBounds(alFirst.dateStr)) ||
       (aFirst && inBounds(aFirst.dateStr))){
      discoveryPlays++;
    }
  });
  return Math.min(1, discoveryPlays / n);
}

// Concentration: average rank-weight of artists played in this period, where
// rank is global cumulative standings as of the period end. Playing only your
// #1 all-time artist → ~100%; only your least-played artists → near 0%.
function fingerprintConcentration(list, n, dateBounds){
  const rankWeights = artistRankWeightsAsOf(dateBounds ? dateBounds.to : null);
  let weightSum = 0;
  list.forEach(r=>{ weightSum += rankWeights[r.ca] || 0; });
  return Math.min(1, weightSum / n);
}

function fingerprintToRadar(fp){
  return [fp.consistency, fp.discovery, fp.variance, fp.concentration, fp.replay]
    .map(v => Math.round(v * 1000) / 10);
}

// `cur` is {counts, known}; `prev` is {counts, known, label}, or null when
// there is nothing to compare against. counts = distinct tracks/albums/artists
// played; known = how many the library lists.
function renderMusicRatioChart(canvasId, statsId, chartKey, cur, prev){
  const curCounts = cur.counts, known = cur.known;
  const prevCounts = prev ? prev.counts : null;
  const prevKnown = prev ? prev.known : null;
  const prevLabel = prev ? prev.label : null;
  destroyChart(chartKey);
  const canvas = document.getElementById(canvasId);
  if(!canvas) return;
  const tracksColor = cssColor('--color-discovery-tracks');
  const albumsColor = cssColor('--color-discovery-albums');
  const artistsColor = cssColor('--color-discovery-artists');
  const emptyColor = cssColor('--color-listening-clock-empty');
  const hasPrev = !!(prevCounts && (prevCounts.tracks || prevCounts.albums || prevCounts.artists));
  const cat = known || { tracks: 0, albums: 0, artists: 0 };
  const prevCat = prevKnown || { tracks: 0, albums: 0, artists: 0 };
  const ring = (played, knownN) => {
    if(!knownN || knownN <= 0) return [Math.max(played, 1), 0.0001];
    const filled = Math.min(1, played / knownN);
    const rest = Math.max(0, 1 - filled);
    return rest < 1e-6 ? [1, 0] : [filled, rest];
  };
  CHART_REFS[chartKey] = new Chart(canvas, {
    type: 'doughnut',
    data: { datasets: [
      { label: 'Tracks', data: ring(curCounts.tracks, cat.tracks), backgroundColor: [tracksColor, emptyColor], borderWidth: 0, weight: 1.15 },
      { label: 'Albums', data: ring(curCounts.albums, cat.albums), backgroundColor: [albumsColor, emptyColor], borderWidth: 0, weight: 1.0 },
      { label: 'Artists', data: ring(curCounts.artists, cat.artists), backgroundColor: [artistsColor, emptyColor], borderWidth: 0, weight: 0.85 }
    ]},
    options: {
      responsive: true, maintainAspectRatio: false, cutout: '42%', rotation: -90 * Math.PI / 180,
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: {
          title: items => items[0] ? items[0].dataset.label : '',
          label: ctx => {
            if(ctx.dataIndex !== 0) return '';
            const label = ctx.dataset.label;
            const user = label === 'Tracks' ? curCounts.tracks : label === 'Albums' ? curCounts.albums : curCounts.artists;
            const knownN = label === 'Tracks' ? cat.tracks : label === 'Albums' ? cat.albums : cat.artists;
            const prevUser = label === 'Tracks' ? (prevCounts && prevCounts.tracks) || 0 : label === 'Albums' ? (prevCounts && prevCounts.albums) || 0 : (prevCounts && prevCounts.artists) || 0;
            const prevKnownN = label === 'Tracks' ? prevCat.tracks : label === 'Albums' ? prevCat.albums : prevCat.artists;
            const p = coveragePct(user, knownN);
            const prevP = hasPrev ? coveragePct(prevUser, prevKnownN) : null;
            let line = p != null ? (p + '% of library · ' + fmtNum(user) + ' of ' + fmtNum(knownN)) : fmtNum(user);
            if(hasPrev && prevP != null) line += '  ·  vs. ' + prevP + '%' + (prevLabel ? ' ('+prevLabel+')' : '');
            return line;
          }
        }}
      }
    }
  });
  const statsEl = document.getElementById(statsId);
  if(statsEl){
    const row = (dot, title, user, knownN, prevUser, prevKnownN) => {
      const p = coveragePct(user, knownN);
      const prevP = hasPrev ? coveragePct(prevUser, prevKnownN) : null;
      const primary = p != null ? (p + '%') : fmtNum(user);
      let secondary = '';
      if(hasPrev && prevP != null) secondary = 'vs. ' + prevP + '%' + (prevLabel ? ' ('+prevLabel+')' : '');
      else if(!hasPrev) secondary = 'of library';
      return '<div><div class="cs-label"><span class="cs-dot" style="background:'+dot+'"></span>'+title+'</div><div class="cs-value">'+primary+'</div>'+(secondary?'<div class="cs-sub">'+secondary+'</div>':'')+'</div>';
    };
    statsEl.innerHTML =
      row(tracksColor, 'Tracks', curCounts.tracks, cat.tracks, hasPrev ? prevCounts.tracks : 0, prevCat.tracks) +
      row(albumsColor, 'Albums', curCounts.albums, cat.albums, hasPrev ? prevCounts.albums : 0, prevCat.albums) +
      row(artistsColor, 'Artists', curCounts.artists, cat.artists, hasPrev ? prevCounts.artists : 0, prevCat.artists);
  }
}

function renderListeningFingerprintChart(canvasId, chartKey, curFp, prevFp, prevLabel){
  destroyChart(chartKey);
  const canvas = document.getElementById(canvasId);
  if(!canvas) return;
  const labels = ['Consistency', 'Discovery rate', 'Variance', 'Concentration', 'Replay rate'];
  const you = fingerprintToRadar(curFp);
  const youColor = cssColor('--color-accent');
  const prevColor = cssColor('--color-text-faint');
  const gridColor = cssColor('--color-chart-grid');
  const datasets = [{
    label: prevFp ? 'This period' : 'All time', data: you,
    borderColor: youColor, backgroundColor: cssColor('--color-accent-soft'),
    pointBackgroundColor: youColor, pointBorderColor: youColor, pointRadius: 3, borderWidth: 2
  }];
  if(prevFp){
    datasets.push({
      label: prevLabel ? 'Previous ('+prevLabel+')' : 'Previous period', data: fingerprintToRadar(prevFp),
      borderColor: prevColor, backgroundColor: cssColor('--color-fingerprint-prev-fill'),
      pointBackgroundColor: prevColor, pointBorderColor: prevColor, pointRadius: 3, borderWidth: 1.5, borderDash: [4, 3]
    });
  }
  CHART_REFS[chartKey] = new Chart(canvas, {
    type: 'radar', data: { labels, datasets },
    options: {
      responsive: true, maintainAspectRatio: false,
      scales: { r: {
        min: 0, max: 100,
        ticks: { stepSize: 25, callback: v => v + '%', showLabelBackdrop: false, color: cssColor('--color-text-faint'), font: { size: 10 } },
        grid: { color: gridColor }, angleLines: { color: gridColor },
        pointLabels: { color: cssColor('--color-text-muted'), font: { size: 11, family: "'Work Sans', sans-serif" } }
      }},
      plugins: {
        legend: { display: !!prevFp, position: 'top', align: 'end', labels: { boxWidth: 12, boxHeight: 12, usePointStyle: false, color: cssColor('--color-text-muted'), font: { size: 11 } } },
        tooltip: { callbacks: { label: ctx => ctx.dataset.label + ': ' + ctx.parsed.r + '%' } }
      }
    }
  });
}


// x-axis bounds for a real-spacing Canadian chart: the first and last point
// that actually has data, so the line starts and ends at the plot edges with
// no empty margin. (A lone point gets a small pad so the axis has a span.)
function canadianXBounds(xs){
  const lo = xs[0], hi = xs[xs.length-1];
  return lo === hi ? { xMin: lo - 0.5, xMax: hi + 0.5 } : { xMin: lo, xMax: hi };
}

// Tooltip positioner for the Canadian-content charts: anchors the tooltip to
// the data point itself. The default ('average') also counts the dashed target
// line's element at the same x, which pulls the tooltip to a spot between the
// line and the target instead of on the point.
if(typeof Chart !== 'undefined' && Chart.Tooltip && Chart.Tooltip.positioners){
  Chart.Tooltip.positioners.canadianPoint = function(items){
    const hit = items.find(i => i.datasetIndex === 0) || items[0];
    return hit ? { x: hit.element.x, y: hit.element.y } : false;
  };
}

// "% Canadian, with dashed target line" chart, shared by the Overview tab's
// quarterly trend (canChart) and the Report tab's per-period trend
// (reportCanChart). Callers pass only buckets that have data, so the line is
// always continuous. `tooltipLabelFn` gets the Chart.js tooltip context for
// the data line (the target line is filtered out of tooltips). `opts`:
//   titleFn  custom tooltip title
//   xTicks   extra x-tick options (category axis only)
//   xs       numeric x position per point. When given, the x-axis is a linear
//            "real spacing" axis: points sit where they fall in time (days or
//            weeks since the period started), so a quiet stretch shows as
//            distance instead of looking like consecutive days.
//   xMin/xMax, xLabelFn  axis bounds and tick label formatter for that axis
//   xTickValues  optional explicit tick positions (e.g. each January)
// Look: monotone interpolation (smooth, but never overshoots below 0% or above
// the real values the way a plain bezier tension does on spiky data), a
// y-axis floored at 0, and point markers hidden until hover on every Canadian
// chart so all periods look the same however many points they have.
function buildCanadianLineChart(canvasId, labels, pcts, tooltipLabelFn, opts){
  opts = opts || {};
  const line = cssColor('--color-canadian-line');
  const linear = Array.isArray(opts.xs);
  const T = CANADIAN_TARGET_PCT;
  const tooltipCallbacks = { label: tooltipLabelFn };
  if(opts.titleFn) tooltipCallbacks.title = opts.titleFn;
  const xScale = linear
    ? { type:'linear', min:opts.xMin, max:opts.xMax, grid:{display:false},
        ticks:{ precision:0, maxTicksLimit:8, maxRotation:0,
                callback: v => Number.isInteger(v) && opts.xLabelFn ? opts.xLabelFn(v) : '' },
        afterBuildTicks: opts.xTickValues ? (scale => { scale.ticks = opts.xTickValues.map(value => ({ value })); }) : undefined }
    : { grid:{display:false}, ticks: Object.assign({ autoSkip:true, maxTicksLimit:16, maxRotation:0 }, opts.xTicks) };
  return new Chart(document.getElementById(canvasId), {
    type:'line',
    data:{ labels: linear ? undefined : labels,
      datasets:[
        { data: linear ? pcts.map((y,i)=>({x:opts.xs[i], y})) : pcts,
          borderColor: line, backgroundColor: cssColor('--color-canadian-fill'), fill:true,
          cubicInterpolationMode:'monotone', borderWidth:2,
          pointRadius:0, pointHoverRadius:5, pointBackgroundColor: line },
        { data: linear ? pcts.map((_,i)=>({x:opts.xs[i], y:T})) : pcts.map(()=>T),
          borderColor:cssColor('--color-canadian-target'),
          borderDash:[4,4], borderWidth:1, pointRadius:0, pointHoverRadius:0, pointHitRadius:0 }
      ]},
    options:{ responsive:true, maintainAspectRatio:false,
      interaction:{ mode:'index', intersect:false },
      plugins:{ legend:{display:false}, tooltip:{ position:'canadianPoint', filter: item => item.datasetIndex===0, callbacks: tooltipCallbacks } },
      scales:{
        x: xScale,
        y:{ min:0, suggestedMax:40, grid:{color:cssColor('--color-chart-grid')}, ticks:{ callback: v=>v+'%' } }
      }
    }
  });
}

// "Music by decade" bar chart, shared by the Overview tab (all-time) and the
// Report tab (current period) -- same layout, tooltip, and click-to-library
// wiring in both places, differing only in which rows/total feed it.
function renderDecadeBarChart(canvasId, rows, total, navigate){
  const canvas = document.getElementById(canvasId);
  const link = libraryLink(canvas, {
    resolveTarget: (di, i) => { const row = rows[i]; return row ? row.decade : null; },
    navigate
  });
  return new Chart(canvas, {
    type:'bar',
    data:{ labels: rows.map(d=>d.decade+'s'),
      datasets:[{ data: rows.map(d=>d.count), backgroundColor: cssColor('--color-decade-bars'), borderRadius:2, barPercentage:0.65 }] },
    options:{ indexAxis:'y', responsive:true, maintainAspectRatio:false,
      plugins:{ legend:{display:false}, tooltip:{ callbacks:{
        // Return a string[] so every line is in tip.body and chartJsExternalTooltip shows it
        label: c => {
          const row = rows[c.dataIndex];
          const lines = [scrobbleLine(c.parsed.x, total)];
          if(row && row.topAlbum){
            const title = formatAlbumTitle(row.topArtist, row.topAlbum);
            lines.push(row.topArtist ? 'Top album: '+esc(title)+' by '+esc(row.topArtist) : 'Top album: '+esc(title));
          }
          return lines;
        },
      } } },
      scales:{ x:{ grid:{color:cssColor('--color-chart-grid')} }, y:{ grid:{display:false} } },
      onClick: link.onClick,
      onHover: link.onHover
    }
  });
}

// Bar chart alternative to the heatmap for a single month's daily scrobbles --
// a month only has ~28-31 days, so a heatmap grid (5-6 short rows) leaves a lot
// of the fixed-height container empty; a bar chart fills the same space better.
function renderMonthBarChart(containerId, monthKey, scrobbles){
  const el = document.getElementById(containerId);
  if(!el) return;
  destroyChart('subPeriod');
  el.innerHTML = '<div class="chart-box" style="width:100%;height:100%;"><canvas id="subPeriodBarChart"></canvas></div>';

  const [y,m] = monthKey.split('-').map(Number);
  const dim = new Date(Date.UTC(y,m,0)).getUTCDate();
  const counts = Array(dim).fill(0);
  scrobbles.forEach(r=>{
    const d = Number(r.dateStr.split('-')[2]);
    counts[d-1]++;
  });
  // Each bar is one calendar day → Library scrobbles for that day.
  const subPeriodCanvas = document.getElementById('subPeriodBarChart');
  const subPeriodLink = libraryLink(subPeriodCanvas, {
    resolveTarget: (di, i) => dayKeyFor(monthKey, i+1),
    navigate: goToLibraryScrobblesByDate
  });
  CHART_REFS.subPeriod = new Chart(subPeriodCanvas, {
    type:'bar',
    data:{
      labels: counts.map((_,i)=>String(i+1)),
      datasets:[{
        data: counts,
        backgroundColor: cssColor('--color-daily-scrobble-bars'),
        borderRadius:2, barPercentage:0.75, categoryPercentage:0.9
      }]
    },
    options:{
      responsive:true, maintainAspectRatio:false,
      plugins:{
        legend:{display:false},
        tooltip:{ callbacks:{
          label: ctx => scrobbleLine(ctx.parsed.y, counts.reduce((a,b)=>a+b, 0))
        } }
      },
      scales:{
        x:{ grid:{display:false}, ticks:{ maxRotation:0, autoSkip:false, font:{size:10} } },
        y:{ grid:{color:cssColor('--color-chart-grid')}, beginAtZero:true, ticks:{ precision:0 } }
      },
      onClick: subPeriodLink.onClick,
      onHover: subPeriodLink.onHover
    }
  });
}

// Report tab "Canadian content" sub-period chart, one point per day (week and
// month reports) or per week (year reports). To keep it smooth without
// distorting anything, each point is a pooled share over a short window:
//   year  → trailing 4 weeks      month → trailing 7 days
//   week  → running share since Monday (ends on the week's total)
// Counts are pooled (Canadian / all scrobbles in the window), never averaged
// percentages, and windows never reach outside the report's own period. Points
// sit on a real-spacing x-axis, so an empty stretch shows as distance. The
// tooltip names the window and shows the scrobble count behind every value.
const CAN_CHART_NOTES = {
  year:  { tip:'trailing 4 weeks',        callout:'a trailing 4-week share' },
  month: { tip:'trailing 7 days',         callout:'a trailing 7-day share' },
  week:  { tip:'so far this week',        callout:'the running share through the week' }
};
function renderReportCanChart(type, key, curScrobbles){
  const card = document.getElementById('reportCanChartCard');
  destroyChart('reportCan');
  if(!hasLibraryData()){ setVisible(card, false); return; }

  const series = type==='year'  ? canadianWeeklyForYear(curScrobbles, key)
               : type==='month' ? canadianDailyForMonth(curScrobbles, key)
               :                  canadianDailyFor(curScrobbles, key);
  const rows = series && series.rows, buckets = series && series.buckets;
  if(!rows || !rows.length){ setVisible(card, false); return; }
  card.style.display = '';

  const bucketLabel = i => {
    const b = buckets[i];
    if(!b) return '';
    if(type==='week') return WEEKDAY_SHORT[(new Date(b+'T00:00:00Z').getUTCDay() + 6) % 7];
    return fmtDayMonth(b);
  };
  const note = CAN_CHART_NOTES[type].tip;

  CHART_REFS.reportCan = buildCanadianLineChart('reportCanChart', null, rows.map(r=>r.pct), c => {
    const row = rows[c.dataIndex];
    return `${row.pct}% Canadian (${fmtNum(row.can)} of ${fmtNum(row.total)} scrobbles, ${note})`;
  }, {
    xs: rows.map(r=>r.x),
    xMin: canadianXBounds(rows.map(r=>r.x)).xMin, xMax: canadianXBounds(rows.map(r=>r.x)).xMax,
    xLabelFn: bucketLabel,
    titleFn: items => {
      const row = rows[items[0].dataIndex];
      const b = row.key;
      return type==='year' ? 'Week of ' + fmtDayMonth(b)
           : type==='week' ? WEEKDAY_SHORT[(new Date(b+'T00:00:00Z').getUTCDay() + 6) % 7] + ' ' + fmtDayMonth(b)
           : fmtDayMonth(b);
    }
  });
}

// ---- manual color scale (see renderCountryMap comment for why this is
// computed by hand instead of handed to jsvectormap's built-in scale/
// normalizeFunction) ----
const MAP_BUCKET_COUNT = 10;

function lerpColor(t){ return lerpCssColor('--color-map-low', '--color-map-high', t); }

// Renders a hoverable world map into #containerId, keyed on ISO2 country codes.
// countryRows: [{country, iso, count, topArtist, topArtistCount}], from countryRowsFor().
function renderCountryMap(containerId, refKey, countryRows, totalScrobbles){
  // jsvectormap has a known bug where re-initializing a map on a container
  // that already held one (e.g. switching year -> month -> week on the
  // Report tab) can leave the old SVG behind (duplicate map) and miscompute
  // its color scale on the new instance (regions render black/inverted).
  // destroy() alone isn't reliable against this, so we also force-clear the
  // container's DOM ourselves before creating the next instance.
  if(MAP_REFS[refKey]){
    try { MAP_REFS[refKey].destroy(); } catch(e){ /* ignore -- clearing DOM below is what actually matters */ }
    MAP_REFS[refKey] = null;
  }
  const el = document.getElementById(containerId);
  if(!el) return;
  el.innerHTML = '';

  // jsvectormap computes its pan/zoom transform from the container's
  // rendered size. A map built while its wrapper is display:none has a 0x0
  // container, which makes jsvectormap compute "scale(NaN) translate(NaN, NaN)"
  // and log a console warning, so skip building it while hidden.
  // renderReport() runs (and builds this) every time the Report tab is
  // opened, by which point the container has a real size.
  if(el.offsetWidth===0 && el.offsetHeight===0) return;

  const withIso = (countryRows||[]).filter(c=>c.iso);
  if(!withIso.length) return;

  // Precompute each country's fill color ourselves (log scale, since one or
  // two countries -- e.g. the US -- usually dwarf everything else) and hand
  // jsvectormap a discrete color bucket per region rather than raw counts.
  // This sidesteps its internal min/max/scale computation entirely, which is
  // the actual source of the black/inverted coloring bug.
  const counts = withIso.map(c=>c.count);
  const min = Math.min(...counts), max = Math.max(...counts);
  const logMin = Math.log(min+1), logMax = Math.log(max+1);
  const span = logMax - logMin;

  const scale = {};
  for(let i=0;i<MAP_BUCKET_COUNT;i++){
    scale['b'+i] = lerpColor(i/(MAP_BUCKET_COUNT-1));
  }

  const values = {}, meta = {};
  withIso.forEach(c=>{
    const t = span>0 ? (Math.log(c.count+1)-logMin)/span : 1;
    const bucket = Math.min(MAP_BUCKET_COUNT-1, Math.round(t*(MAP_BUCKET_COUNT-1)));
    values[c.iso] = 'b'+bucket;
    meta[c.iso] = c;
  });

  MAP_REFS[refKey] = new jsVectorMap({
    selector: '#'+containerId,
    map: 'world',
    backgroundColor: 'transparent',
    zoomButtons: false,
    zoomOnScroll: false,
    showTooltip: false, // replaced by our own shared tooltip (see bindMapTooltips) so it matches every other tooltip on the site
    regionStyle: {
      initial: { fill:cssColor('--color-map-empty'), fillOpacity:1, stroke:cssColor('--color-map-stroke'), strokeWidth:0.6 },
      hover: { fillOpacity:1, cursor:'pointer', stroke:cssColor('--color-heatmap-hover'), strokeWidth:1.0 }
    },
    series: {
      regions: [{
        attribute: 'fill',
        values,
        scale
      }]
    },
    onLoaded(){ bindMapTooltips(containerId, meta, totalScrobbles); }
  });
  bindMapTooltips(containerId, meta, totalScrobbles); // belt-and-suspenders, in case onLoaded already fired
  // Card flex layout may not have resolved size on the same tick the map is
  // created -- force a resize once layout has been computed.
  requestAnimationFrame(()=>{
    try { if(MAP_REFS[refKey] && MAP_REFS[refKey].updateSize) MAP_REFS[refKey].updateSize(); } catch(e){}
  });
}

// Wires up our shared .chart-tooltip (same fade/anchor/caret behavior as the
// heatmap and clock) on the map's region paths, instead of jsvectormap's own
// built-in tooltip (disabled via showTooltip:false above).
function bindMapTooltips(containerId, meta, totalScrobbles){
  const el = document.getElementById(containerId);
  if(!el) return;
  el.querySelectorAll('path[data-code]').forEach(path=>{
    if(path.dataset.tooltipBound) return; // avoid double-binding if called more than once
    path.dataset.tooltipBound = '1';
    libraryLink(path, {
      resolve(){
        const m = meta[path.getAttribute('data-code')];
        if(!m) return null;
        return {
          title: m.country,
          lines: [scrobbleLine(m.count, totalScrobbles), 'Top Artist: '+esc(m.topArtist)],
          clickTarget: m.iso ? { iso: m.iso, country: m.country } : null
        };
      },
      position(tt, evt){ positionTooltipAtPoint(tt, evt.clientX, evt.clientY); },
      navigate(t){ goToLibraryByCountry(t.iso, t.country); }
    });
  });
}

function renderReport(){
  window.scrollTo({ top: 0, behavior: 'smooth' });

  const type = STATE.reportType, key = STATE.reportKey;
  const list = PERIOD_INDEXES[type];
  const idx = list.indexOf(key);
  document.getElementById('periodPrev').disabled = idx<=0;
  document.getElementById('periodNext').disabled = idx>=list.length-1;

  const curScrobbles = scrobblesInPeriod(ENRICHED, type, key);
  const prevKey = prevPeriodKey(type, key);
  const prevScrobbles = scrobblesInPeriod(ENRICHED, type, prevKey);

  const cur = computeStats(curScrobbles, type, key);
  const prev = computeStats(prevScrobbles, type, prevKey);

  if(cur.n===0){
    setVisible('reportEmpty', true);
    setVisible('reportBody', false);
    return;
  }
  setVisible('reportEmpty', false);
  setVisible('reportBody', true);

  const ctx = {type, key, prevKey, cur, prev, curScrobbles, prevScrobbles};
  renderReportStatGrid(ctx);
  renderReportSubPeriod(ctx);
  renderReportLists(ctx);
  renderReportDowChart(ctx);
  renderListeningClock('reportHourChart', 'reportHourChartBusiest', cur.hourArr);
  renderCountryBreakdown({
    cardId:'reportCountryCard', mapId:'reportCountryMap', scope:'report',
    rows: cur.countryRows, total: cur.n,
    pendingId:'reportCountryPending', pendingWhenEmpty: TRACK_META ? 'none' : 'block'
  });
  renderReportCanadian(ctx);
  renderDecadeBreakdown('reportDecadeCard', 'reportDecadeChart', 'decade', cur.decades, cur.n);
  renderReportRatioAndFingerprint(ctx);
  renderReportFacts(ctx);
}

function renderReportStatGrid(ctx){
  const {type, prevKey, cur, prev} = ctx;
  const uniqueArtistsCur = cur.newArtists.uniqueCount, uniqueArtistsPrev = prev.newArtists.uniqueCount;
  const uniqueAlbumsCur = cur.newAlbums.uniqueCount, uniqueAlbumsPrev = prev.newAlbums.uniqueCount;
  const uniqueTracksCur = cur.newTracks.uniqueCount, uniqueTracksPrev = prev.newTracks.uniqueCount;

  const scrobCmp = pctChange(cur.n, prev.n);
  const artCmp = pctChange(uniqueArtistsCur, uniqueArtistsPrev);
  const albCmp = pctChange(uniqueAlbumsCur, uniqueAlbumsPrev);
  const trkCmp = pctChange(uniqueTracksCur, uniqueTracksPrev);

  const statCards = [
    [fmtNum(cur.n), 'scrobbles', scrobCmp],
    [fmtNum(uniqueArtistsCur), 'artists', artCmp],
    [fmtNum(uniqueAlbumsCur), 'albums', albCmp],
    [fmtNum(uniqueTracksCur), 'tracks', trkCmp],
  ];
  if(cur.canadian && cur.canadian.pct!=null){
    const canCmp = ppChange(cur.canadian.pct, prev.canadian && prev.canadian.pct);
    statCards.push([cur.canadian.pct+'%', 'Canadian', canCmp]);
  }
  document.getElementById('reportStatGrid').innerHTML = statCards.map(s=>`
    ${statCardHtml(s[1], s[0], 'vs. ' + periodLabel(type,prevKey), s[2])}
  `).join('');
}

// Sub-period view: year reports get a days-of-year heatmap, month reports a
// daily bar chart, week reports have no sub-period card.
function renderReportSubPeriod(ctx){
  const {type, key, cur, curScrobbles} = ctx;
  const subCard = document.getElementById('subPeriodCard');
  if(type==='week'){
    setVisible(subCard, false);
    destroyChart('subPeriod');
    return;
  }
  subCard.style.display = '';
  if(type==='year') destroyChart('subPeriod');
  document.getElementById('subPeriodTitle').textContent = 'Daily Scrobbles';
  setText('subPeriodDesc', periodLabel(type,key));
  if(type==='year'){
    renderHeatmap('subPeriodHeatmap', buildYearHeatmap(Number(key), curScrobbles), {dateClickable:true, totalScrobbles: cur.n});
  } else {
    renderMonthBarChart('subPeriodHeatmap', key, curScrobbles);
  }
  renderChartSideStat('subPeriodBusiest', busiestDaySideStats(cur.busiestDay, fmtDayMonth));
}

// Top lists, this period's discoveries (new artists/tracks/albums), and the
// first-scrobble callout.
function renderReportLists(ctx){
  const {cur} = ctx;
  renderTopMusicLists(
    { artist:'reportArtistList', track:'reportTrackList', album:'reportAlbumList' },
    { artist: cur.topArtists, track: cur.topTracks, album: cur.topAlbums },
    { artist: cur.newArtists.uniqueCount, track: cur.newTracks.uniqueCount, album: cur.newAlbums.uniqueCount }
  );

  const disc = cur.discoveries;
  renderTopMusicLists(
    { artist:'reportNewArtistList', track:'reportNewTrackList', album:'reportNewAlbumList' },
    { artist: disc.artists, track: disc.tracks, album: disc.albums },
    { artist: disc.artists.length, track: disc.tracks.length, album: disc.albums.length },
    { limit: DISCOVERY_LIMIT, viewAllKind: 'discoveries', empty: {
      artist: 'No new artists discovered this period.',
      track:  'No new tracks discovered this period.',
      album:  'No new albums discovered this period.'
    } }
  );
  setText('reportNewArtistsDesc', discoveryDescText('artist', cur.newArtists.newCount, disc.artists.length));
  setText('reportNewTracksDesc',  discoveryDescText('track',  cur.newTracks.newCount,  disc.tracks.length));
  setText('reportNewAlbumsDesc',  discoveryDescText('album',  cur.newAlbums.newCount,  disc.albums.length));

  const first = cur.firstScrobble;
  document.getElementById('firstTrackCallout').innerHTML = first
    ? `First scrobble of this period: <b>${esc(canonicalTrackName(first.artist, first.track))}</b> by <b>${esc(canonicalArtistName(first.artist))}</b> on ${fmtDateNice(first.dateStr)}.`
    : '';
}

function renderReportDowChart(ctx){
  const {type, key, prevKey, cur, prev} = ctx;
  // When the report period is a single week, each bar maps to exactly one
  // calendar date (Mon of that week + index). Year/month aggregates span many
  // Mondays/etc., so those bars stay non-clickable.
  destroyChart('dow');
  // One calendar date per weekday bar for the current week and the previous
  // week (prevKey), so both series are clickable into the Library.
  const weekDayDates = (type==='week') ? weekDates(key) : null;
  const prevWeekDayDates = (type==='week' && prevKey) ? weekDates(prevKey) : null;
  const weekClickDates = [weekDayDates, prevWeekDayDates];
  // The single source of truth for "does this bar navigate, and to what
  // date" -- used by the tooltip footer, onClick, and onHover cursor alike,
  // so a bar can never claim to be clickable (footer/cursor) without
  // actually being clickable, or vice versa. Returns null for non-week
  // reports, and also for the "previous period" series when there's no
  // earlier week to link to (e.g. the very first tracked week).
  const weekBarDate = (datasetIndex, index) => {
    const dates = weekClickDates[datasetIndex];
    return (dates && dates[index]) || null;
  };
  const dowCanvas = document.getElementById('reportDowChart');
  const dowLink = libraryLink(dowCanvas, {resolveTarget: weekBarDate, navigate: goToLibraryScrobblesByDate});
  CHART_REFS.dow = new Chart(dowCanvas, {
    type:'bar',
    data:{ labels: WEEKDAY_SHORT, datasets:[
      { label: periodLabel(type,key), data: cur.weekday, backgroundColor:cssColor('--color-weekly-scrobble-bars'), borderRadius:2, barPercentage:0.6 },
      { label: periodLabel(type,prevKey), data: prev.weekday, backgroundColor:cssColor('--color-weekly-scrobble-bars-prev'), borderRadius:2, barPercentage:0.6 }
    ]},
    options:{ responsive:true, maintainAspectRatio:false,
      plugins:{ legend:{display:true, labels:{boxWidth:10}}, tooltip:{ callbacks:{
        title: items => items[0] ? items[0].label+' · '+items[0].dataset.label : '',
        label: c => scrobbleLine(c.parsed.y, c.datasetIndex === 0 ? cur.n : (prev && prev.n))
      } } },
      scales:{ x:{ grid:{display:false} }, y:{ grid:{color:cssColor('--color-chart-grid')} } },
      onClick: dowLink.onClick,
      onHover: dowLink.onHover
    }
  });
  renderChartSideStat('reportDowChartBusiest', busiestWeekdaySideStats(cur.weekday));
}

function renderReportCanadian(ctx){
  const {type, key, cur, prev, curScrobbles} = ctx;
  renderReportCanChart(type, key, curScrobbles);
  if(cur.canadian && cur.canadian.pct!=null){
    const co = document.getElementById('reportCanCallout');
    setVisible(co, true);
    const prevBit = (prev.canadian && prev.canadian.pct!=null) ? ` Previous period: <b>${prev.canadian.pct}%</b>.` : '';
    co.innerHTML = `<b>${cur.canadian.pct}%</b> Canadian this period.${prevBit} Chart shows ${CAN_CHART_NOTES[type].callout}.`;
  } else {
    setVisible('reportCanCallout', false);
  }
}

function renderReportRatioAndFingerprint(ctx){
  const {type, key, prevKey, cur, prev, curScrobbles, prevScrobbles} = ctx;
  const prevLabel = prevKey ? periodLabelShort(type, prevKey) : '';
  const bounds = periodDateBounds(type, key);
  const prevBounds = prevKey ? periodDateBounds(type, prevKey) : null;
  const curFingerprint = computeListeningFingerprint(curScrobbles, periodDayCount(type, key) || 1, cur.activeDays, bounds);
  let prevFingerprint = null;
  if(prevScrobbles.length && prevKey){
    prevFingerprint = computeListeningFingerprint(prevScrobbles, periodDayCount(type, prevKey) || 1, prev.activeDays, prevBounds);
  }
  renderRatioAndFingerprint(REPORT_RATIO_IDS, {
    counts: uniqueEntityCounts(curScrobbles),
    known: knownCatalogCounts(bounds ? bounds.to : null),
    fingerprint: curFingerprint
  }, {
    counts: uniqueEntityCounts(prevScrobbles),
    known: knownCatalogCounts(prevBounds ? prevBounds.to : null),
    fingerprint: prevFingerprint,
    label: prevLabel
  });
}

function renderReportFacts(ctx){
  const {type, key, prevKey, cur, prev} = ctx;
  const hoursCmp = (cur.totalSeconds!=null && prev.totalSeconds!=null) ? pctChange(cur.totalSeconds, prev.totalSeconds) : null;
  const avgPerDay = round1(cur.n/periodDayCount(type,key));
  const prevAvgPerDay = round1(prev.n/periodDayCount(type,prevKey));
  const avgCmp = pctChange(avgPerDay, prevAvgPerDay);
  const streakCmp = absChange(cur.longestStreak, prev.longestStreak);
  const prevLabel = periodLabel(type, prevKey);

  const facts = [
    [
      fmtDurationWords(cur.totalSeconds) + (hoursCmp ? ` <span class="cmp ${hoursCmp.cls}">${hoursCmp.label}</span>` : ''),
      'Listening time',
      `vs ${fmtDurationWords(prev.totalSeconds)} (${prevLabel})`
    ],
    [
      avgPerDay + ' /day' + ` <span class="cmp ${avgCmp.cls}">${avgCmp.label}</span>`,
      'Average scrobbles',
      `vs ${prevAvgPerDay} (${prevLabel})`
    ],
    [
      cur.longestStreak + ' day' + (cur.longestStreak===1?'':'s') + ' in a row' + ` <span class="cmp ${streakCmp.cls}">${streakCmp.label}</span>`,
      'Longest streak',
      `vs ${prev.longestStreak} (${prevLabel})`
    ],
  ];
  document.getElementById('reportFactGrid').innerHTML = facts.map(f=>
    factCardHtml(f[1], f[0], f[2])
  ).join('');
}

// ============================================================
// LIBRARY TAB
// ============================================================
// Full (not top-5) artist/album/track lists, click-through filtered:
// artist -> its albums -> a specific album's tracks. Filtering re-derives
// from the raw scrobbles each time (rather than filtering the pre-aggregated
// rows) so it stays correct for soundtrack/various-artists albums, where an
// artist's own scrobbles can belong to an album credited to "Various Artists".
const LIBRARY_PAGE_SIZE = 50;
const LIBRARY_STATE = {
  subTab: 'artists',
  filterArtist: null, filterAlbumKey: null, filterAlbumLabel: null,
  filterTrackKey: null, filterTrackLabel: null,
  filterCountryIso: null, filterCountryLabel: null,
  filterDecade: null,
  // When true, list only entities whose first-ever scrobble falls inside the
  // active library date range (Reports Discoveries → Library).
  filterDiscoveries: false,
  searchQuery: '',
  datePreset: 'all', dateFrom: null, dateTo: null,
  page: 0
};

function clearLibrarySearch(){
  LIBRARY_STATE.searchQuery = '';
  const searchEl = document.getElementById('librarySearch');
  if(searchEl) searchEl.value = '';
}

function clearLibraryDateRange(){
  LIBRARY_STATE.datePreset = 'all';
  LIBRARY_STATE.dateFrom = null;
  LIBRARY_STATE.dateTo = null;
  const preset = document.getElementById('libraryDatePreset');
  if(preset) preset.value = 'all';
  const custom = document.getElementById('libraryDateCustom');
  if(custom) setVisible(custom, false);
  const fromEl = document.getElementById('libraryDateFrom');
  const toEl = document.getElementById('libraryDateTo');
  if(fromEl) fromEl.value = '';
  if(toEl) toEl.value = '';
}

// The artist → album → track drill-down filters nest, so clearing one level
// also clears everything below it.
function clearLibraryTrackFilter(){
  LIBRARY_STATE.filterTrackKey = null;
  LIBRARY_STATE.filterTrackLabel = null;
}
function clearLibraryAlbumFilter(){
  LIBRARY_STATE.filterAlbumKey = null;
  LIBRARY_STATE.filterAlbumLabel = null;
  clearLibraryTrackFilter();
}
function clearLibraryArtistFilter(){
  LIBRARY_STATE.filterArtist = null;
  clearLibraryAlbumFilter();
}

function resetLibraryFilters(){
  clearLibraryArtistFilter();
  LIBRARY_STATE.filterCountryIso = null;
  LIBRARY_STATE.filterCountryLabel = null;
  LIBRARY_STATE.filterDecade = null;
  LIBRARY_STATE.filterDiscoveries = false;
  clearLibrarySearch();
  clearLibraryDateRange();
  LIBRARY_STATE.page = 0;
  LIBRARY_STATE.subTab = 'artists';
}

// Scopes the Library's date range to the active Report period (year/month/
// week) when a click-to-Library handler fires from the Report tab, or
// leaves it at "all time" for an Overview click. Shared by every
// goToLibrary* handler that doesn't set its own explicit date range
// (goToLibraryScrobblesByDate is the one exception, since a date-heatmap
// click already knows the exact date).
function scopeLibraryDateToActiveView(){
  const reportTab = document.getElementById('tab-report');
  const onReport = reportTab && reportTab.style.display !== 'none';
  if(onReport){
    const b = reportPeriodDateBounds();
    if(b) setLibraryCustomDateRange(b.from, b.to);
  }
}

// Drop drill-down filters that don't apply to the given sub-tab.
// Hierarchy: artists (none) ← albums (artist) ← tracks (artist, album) ← scrobbles (artist, album, track)
function pruneLibraryFiltersForSubTab(subTab){
  if(subTab === 'artists') clearLibraryArtistFilter();
  else if(subTab === 'albums') clearLibraryAlbumFilter();      // keeps the artist filter
  else if(subTab === 'tracks') clearLibraryTrackFilter();      // keeps artist + album filters
  // scrobbles: keep all three
}

function reportPeriodDateBounds(){
  const type = STATE.reportType, key = STATE.reportKey;
  if(!type || !key) return null;
  if(type === 'year'){
    return { from: key + '-01-01', to: key + '-12-31' };
  }
  if(type === 'month'){
    const [y, m] = key.split('-').map(Number);
    const lastDay = daysInMonth(y, m);
    return {
      from: key + '-01',
      to: dayKeyFor(key, lastDay)
    };
  }
  if(type === 'week'){
    const start = new Date(key + 'T00:00:00Z');
    const end = new Date(start.getTime() + 6 * MS_PER_DAY);
    return { from: key, to: ymd(end) };
  }
  return null;
}

function libraryDateBounds(){
  if(LIBRARY_STATE.datePreset === 'all' || !LIBRARY_STATE.datePreset) return null;
  if(LIBRARY_STATE.datePreset === 'custom'){
    const from = LIBRARY_STATE.dateFrom || null;
    const to = LIBRARY_STATE.dateTo || null;
    if(!from && !to) return null;
    return { from, to };
  }
  const days = Number(LIBRARY_STATE.datePreset);
  if(!days || !ENRICHED || !ENRICHED.length) return null;
  const lastStr = ENRICHED[ENRICHED.length-1].dateStr;
  const lastD = new Date(lastStr + 'T00:00:00Z');
  const fromD = new Date(lastD.getTime() - (days - 1) * MS_PER_DAY);
  return { from: ymd(fromD), to: lastStr };
}

function setLibraryCustomDateRange(fromStr, toStr){
  LIBRARY_STATE.datePreset = 'custom';
  LIBRARY_STATE.dateFrom = fromStr || null;
  LIBRARY_STATE.dateTo = toStr || null;
  const preset = document.getElementById('libraryDatePreset');
  if(preset) preset.value = 'custom';
  const custom = document.getElementById('libraryDateCustom');
  if(custom) custom.style.display = 'flex';
  const fromEl = document.getElementById('libraryDateFrom');
  const toEl = document.getElementById('libraryDateTo');
  if(fromEl) fromEl.value = fromStr || '';
  if(toEl) toEl.value = toStr || '';
}

function initLibrarySubTabs(){
  document.querySelectorAll('#librarySubNav .seg-btn').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      LIBRARY_STATE.subTab = btn.dataset.subtab;
      // Keep filters that still make sense on the destination sub-tab
      // (e.g. artist filter survives albums→tracks→scrobbles).
      pruneLibraryFiltersForSubTab(LIBRARY_STATE.subTab);
      LIBRARY_STATE.page = 0;
      renderLibraryTab();
    });
  });
}

// Waiting this long after the last keystroke before redrawing means typing
// "queen" redraws once instead of five times.
const LIBRARY_SEARCH_DEBOUNCE_MS = 150;
let librarySearchTimer = null;

function initLibrarySearch(){
  const searchEl = document.getElementById('librarySearch');
  if(searchEl){
    searchEl.addEventListener('input', ()=>{
      LIBRARY_STATE.searchQuery = searchEl.value;
      // Typing a search on Scrobbles replaces any track drill-down so the
      // callout doesn't end up with "matching X · matching x".
      if(LIBRARY_STATE.subTab === 'scrobbles') clearLibraryTrackFilter();
      LIBRARY_STATE.page = 0;
      LIBRARY_STATE._searchTyping = true;
      clearTimeout(librarySearchTimer);
      librarySearchTimer = setTimeout(renderLibraryTab, LIBRARY_SEARCH_DEBOUNCE_MS);
    });
  }
}

// Date preset dropdown plus the custom from/to inputs.
function initLibraryDateControls(){
  const presetEl = document.getElementById('libraryDatePreset');
  const customWrap = document.getElementById('libraryDateCustom');
  const fromEl = document.getElementById('libraryDateFrom');
  const toEl = document.getElementById('libraryDateTo');

  if(ENRICHED && ENRICHED.length){
    const min = ENRICHED[0].dateStr, max = ENRICHED[ENRICHED.length-1].dateStr;
    if(fromEl){ fromEl.min = min; fromEl.max = max; }
    if(toEl){ toEl.min = min; toEl.max = max; }
  }

  if(presetEl){
    presetEl.addEventListener('change', ()=>{
      LIBRARY_STATE.datePreset = presetEl.value;
      if(presetEl.value === 'custom'){
        if(customWrap) setVisible(customWrap, true, 'flex');
        if(ENRICHED && ENRICHED.length){
          if(fromEl && !fromEl.value) fromEl.value = ENRICHED[0].dateStr;
          if(toEl && !toEl.value) toEl.value = ENRICHED[ENRICHED.length-1].dateStr;
          LIBRARY_STATE.dateFrom = fromEl ? fromEl.value : null;
          LIBRARY_STATE.dateTo = toEl ? toEl.value : null;
        }
      } else {
        if(customWrap) setVisible(customWrap, false);
        LIBRARY_STATE.dateFrom = null;
        LIBRARY_STATE.dateTo = null;
      }
      LIBRARY_STATE.page = 0;
      renderLibraryTab();
    });
  }
  if(fromEl){
    fromEl.addEventListener('change', ()=>{
      LIBRARY_STATE.dateFrom = fromEl.value || null;
      LIBRARY_STATE.datePreset = 'custom';
      if(presetEl) presetEl.value = 'custom';
      LIBRARY_STATE.page = 0;
      renderLibraryTab();
    });
  }
  if(toEl){
    toEl.addEventListener('change', ()=>{
      LIBRARY_STATE.dateTo = toEl.value || null;
      LIBRARY_STATE.datePreset = 'custom';
      if(presetEl) presetEl.value = 'custom';
      LIBRARY_STATE.page = 0;
      renderLibraryTab();
    });
  }
}

function clearLibraryFilter(){
  const keepSub = LIBRARY_STATE.subTab;
  resetLibraryFilters();
  LIBRARY_STATE.subTab = keepSub;
  renderLibraryTab();
}

function switchToLibraryTab(){
  setVisible('tab-overview', false);
  setVisible('tab-report', false);
  setVisible('tab-library', true);
  document.querySelectorAll('.tab-btn').forEach(b=>b.classList.toggle('active', b.dataset.tab==='library'));
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function goToLibrary(itemType, item, opts){
  resetLibraryFilters();
  // opts.dateRange lets a caller that already knows the exact range it means
  // (e.g. one year's bar on the discovery chart) override the default of
  // scoping to whatever Report period happens to be active.
  if(opts && opts.dateRange){
    setLibraryCustomDateRange(opts.dateRange.from, opts.dateRange.to);
  } else {
    scopeLibraryDateToActiveView();
  }
  // opts.discoveries: from Reports Discoveries lists — keep "newly discovered".
  if(opts && opts.discoveries) LIBRARY_STATE.filterDiscoveries = true;

  if(!item){
    // No specific item -- e.g. the ranked list's "See all N in Library" row.
    LIBRARY_STATE.subTab = itemType + 's';
  } else if(itemType==='artist'){
    LIBRARY_STATE.subTab = 'albums';
    LIBRARY_STATE.filterArtist = item.artist;
  } else if(itemType==='album'){
    LIBRARY_STATE.subTab = 'tracks';
    LIBRARY_STATE.filterAlbumKey = item.key;
    LIBRARY_STATE.filterAlbumLabel = formatAlbumTitle(item.artist, item.album);
    // Also scope to the album's artist when known (keeps filter if user switches sub-tabs)
    if(item.artist && item.artist !== 'Various Artists'){
      LIBRARY_STATE.filterArtist = item.artist;
    }
  } else {
    LIBRARY_STATE.subTab = 'scrobbles';
    LIBRARY_STATE.filterTrackKey = trackKey(item.artist, item.track);
    LIBRARY_STATE.filterTrackLabel = item.track;
    if(item.artist) LIBRARY_STATE.filterArtist = item.artist;
  }

  switchToLibraryTab();
  renderLibraryTab();
}

function goToLibraryScrobblesByDate(dateStr){
  resetLibraryFilters();
  setLibraryCustomDateRange(dateStr, dateStr);
  LIBRARY_STATE.subTab = 'scrobbles';

  switchToLibraryTab();
  renderLibraryTab();
}

// Overview/Reports country-map click → Library scoped to that country.
// Overview = all time; Reports = active year/month/week. Artists with multiple
// countries in library_data.json (semicolon-separated) match if any segment
// resolves to the clicked ISO2 code.
function goToLibraryByCountry(iso, countryLabel){
  resetLibraryFilters();
  LIBRARY_STATE.filterCountryIso = iso || null;
  LIBRARY_STATE.filterCountryLabel = countryLabel || iso || null;
  scopeLibraryDateToActiveView();

  switchToLibraryTab();
  renderLibraryTab();
}

// Overview/Reports "Music by decade" bar click → Library scoped to that release decade.
// Overview = all time; Reports = active year/month/week. Decade is the 10-year
// bucket of the track's release year from library_data.json (via TRACK_META).
function goToLibraryByDecade(decade){
  resetLibraryFilters();
  LIBRARY_STATE.filterDecade = (decade == null ? null : Number(decade));
  LIBRARY_STATE.subTab = 'albums';
  scopeLibraryDateToActiveView();

  switchToLibraryTab();
  renderLibraryTab();
}

function goToLibraryDiscoveries(itemType){
  goToLibrary(itemType, null, {discoveries: true});
}

// Overview "New artists/albums/tracks per year" chart click → Library, filtered
// to "newly discovered" for that item type and scoped to that one calendar year.
// Passes an explicit dateRange (see goToLibrary) rather than relying on the
// active-view scoping, since the chart is itself already broken down by year --
// the bar the user clicked IS the date range they mean, regardless of which
// tab they clicked it from.
function goToLibraryDiscoveriesByYear(target){
  goToLibrary(target.itemType, null, {
    discoveries: true,
    dateRange: { from: target.year + '-01-01', to: target.year + '-12-31' }
  });
}


// Renders the pager controls (reusing the same .nav-arrow buttons the Report
// tab's period navigator uses) and returns just this page's slice of rows,
// clamping LIBRARY_STATE.page in case the underlying list got shorter (e.g.
// switching sub-tabs while on page 4 of a list that only has 2 pages).
function paginateLibraryRows(rows){
  const totalPages = Math.max(1, Math.ceil(rows.length / LIBRARY_PAGE_SIZE));
  if(LIBRARY_STATE.page > totalPages-1) LIBRARY_STATE.page = totalPages-1;
  if(LIBRARY_STATE.page < 0) LIBRARY_STATE.page = 0;

  const pagerEl = document.getElementById('libraryPagination');
  if(rows.length <= LIBRARY_PAGE_SIZE){
    setVisible(pagerEl, false);
  } else {
    pagerEl.style.display = 'flex';
    const page = LIBRARY_STATE.page;
    const atStart = page<=0;
    const atEnd = page>=totalPages-1;
    pagerEl.innerHTML = `
      <button class="nav-arrow" id="libPageFirst" ${atStart?'disabled':''} title="First page">«</button>
      <button class="nav-arrow" id="libPagePrev" ${atStart?'disabled':''} title="Previous page">‹</button>
      <span class="lib-page-info">Page ${page+1} of ${totalPages} &nbsp;(${fmtNum(rows.length)} total)</span>
      <button class="nav-arrow" id="libPageNext" ${atEnd?'disabled':''} title="Next page">›</button>
      <button class="nav-arrow" id="libPageLast" ${atEnd?'disabled':''} title="Last page">»</button>
    `;
    const gotoLibraryPage = target => {
      const clamped = Math.max(0, Math.min(totalPages-1, target));
      if(clamped === LIBRARY_STATE.page) return;
      LIBRARY_STATE.page = clamped;
      renderLibraryTab();
    };
    document.getElementById('libPageFirst').addEventListener('click', ()=> gotoLibraryPage(0));
    document.getElementById('libPagePrev').addEventListener('click', ()=> gotoLibraryPage(page-1));
    document.getElementById('libPageNext').addEventListener('click', ()=> gotoLibraryPage(page+1));
    document.getElementById('libPageLast').addEventListener('click', ()=> gotoLibraryPage(totalPages-1));
  }

  const start = LIBRARY_STATE.page * LIBRARY_PAGE_SIZE;
  return { pageRows: rows.slice(start, start+LIBRARY_PAGE_SIZE), start };
}

// Renders the stat card(s) above the list: item count always, an optional
// list of extra cards a sub-tab wants to show (e.g. albums' track count once
// scoped to one artist -- see LIBRARY_SUBTAB_CONFIG.albums.extraStats below),
// and a "scrobbles" card showing the total plays behind everything currently
// visible whenever a filter is active (that total is exactly scope.length,
// since scope is already the raw scrobbles narrowed to the filter).
function renderLibraryStatGrid(itemLabel, itemCount, extraCards, scrobbleTotal){
  const cards = [[fmtNum(itemCount), itemLabel]];
  if(extraCards) cards.push(...extraCards);
  if(scrobbleTotal != null) cards.push([fmtNum(scrobbleTotal), 'scrobbles']);
  document.getElementById('libraryStatGrid').innerHTML = cards.map(c=>
    statCardHtml(c[1], c[0])
  ).join('');
}

// Names a library search should match: the name as shown or scrobbled plus the
// library's aliases[] for it, so searching any known spelling ("freebird" or
// "free bird") finds it on every sub-tab.
function artistSearchNames(artist){
  return searchNamesFor(findAlias(ARTIST_ALIASES, null, normArtist, artist), artist);
}
function trackSearchNames(artist, track){
  return searchNamesFor(findAlias(TRACK_META, artistMatchKey(artist), normTrack, track), track);
}
function albumSearchNames(artist, album){
  return searchNamesFor(findAlias(ALBUM_ALIASES, artistMatchKey(artist), normAlbum, album), album);
}
// For an enriched scrobble (already has its artist key and canonical titles).
function scrobbleTrackNames(r){
  return searchNamesFor(findAlias(TRACK_META, r.na, normTrack, r.ct), r.track);
}
function scrobbleAlbumNames(r){
  return searchNamesFor(findAlias(ALBUM_ALIASES, r.na, normAlbum, r.cal), r.album);
}
// For an album row, which knows its album key (works for soundtrack albums too).
function albumRowSearchNames(it){
  const firstNa = (splitKey(it.key)[0] || '').split('|')[0];
  return searchNamesFor(findAlias(ALBUM_ALIASES, firstNa, normAlbum, it.album), it.album);
}

// The search box text as it is matched: lowercase, trimmed, and without the
// separator character that joins a row's searchable fields (see libraryViewTexts).
function normalizeSearchQuery(q){
  return (q || '').toLowerCase().trim().replace(/\u0001/g, '');
}

// Per-sub-tab config for the library list: how to build its rows, which
// fields a search should match against, how each row's <li> is labeled, and
// what a click on a row drills into. Consolidates what used to be four
// near-identical branches in renderLibraryTab (build rows -> search filter ->
// stat grid -> paginate -> template -> click handler) into one generic
// renderer (renderLibraryRows) driven by this table.
//
// Hooks a sub-tab can define (see renderLibraryRows for how each is called):
//   label          stat-grid title for the item-count card, e.g. 'albums'
//   itemType       'artist' | 'album' | 'track', for art lookup + drill-down
//   buildRows(scope)             -> the rows to display, before search filtering
//   matchFields(it)               -> fields a text search should match against
//   searchExtras(scope) -> it=>[] optional: extra (unshown) fields to search, e.g.
//                                  an artist row also matching its album/track names
//   searchKey(it)                 optional: rows that return the same key have the
//                                  same searchable fields, so the text is built once
//                                  for all of them (15k scrobbles, ~600 spellings)
//   scrobbleTotal(scope, filtered) -> value for the trailing "scrobbles" stat
//                                     card, or null to omit it
//   extraStats(scope, filtered)  -> [[value, label], ...] additional stat cards
//                                   to show alongside the item count and
//                                   scrobbles cards (in the order given) --
//                                   e.g. albums' "tracks" count once scoped
//                                   to one artist, below
//   title(it) / sub(it) / count(it) -> the row's title/subtitle/right-hand text
//   onClick(it)                   -> sets LIBRARY_STATE filters + subTab to
//                                     drill into `it`; omit to make rows
//                                     non-clickable (used by 'scrobbles')
const LIBRARY_SUBTAB_CONFIG = {
  artists: {
    label: 'artists',
    itemType: 'artist',
    buildRows(scope){
      return topArtistsOf(scope, Infinity);
    },
    // search should also match on an artist's albums/tracks, even though
    // this list only displays the artist name
    searchExtras(scope){
      const byNa = {};
      scope.forEach(r=>{
        if(!byNa[r.na]) byNa[r.na] = {albums: new Set(), tracks: new Set()};
        scrobbleAlbumNames(r).forEach(a => { if(a) byNa[r.na].albums.add(a); });
        scrobbleTrackNames(r).forEach(t => byNa[r.na].tracks.add(t));
      });
      return it=>{
        const rel = byNa[artistMatchKey(it.artist)];
        return rel ? [...rel.albums, ...rel.tracks] : [];
      };
    },
    matchFields: it => artistSearchNames(it.artist),
    scrobbleTotal: () => null,
    title: it => it.artist,
    sub: () => '',
    count: it => fmtNum(it.count),
    onClick(it){
      LIBRARY_STATE.filterArtist = it.artist;
      LIBRARY_STATE.subTab = 'albums';
    }
  },
  albums: {
    label: 'albums',
    itemType: 'album',
    buildRows(scope){
      return topAlbumsOf(scope, Infinity);
    },
    searchExtras(scope){
      const byKey = {};
      scope.forEach(r=>{
        const k = albumKey(r);
        if(!byKey[k]) byKey[k] = new Set();
        scrobbleTrackNames(r).forEach(t => byKey[k].add(t));
      });
      return it => byKey[it.key] ? [...byKey[it.key]] : [];
    },
    matchFields: it => [...albumRowSearchNames(it), ...artistSearchNames(it.artist)],
    // Extra stat card(s) beyond the default item-count/scrobbles pair, shown
    // in LIBRARY_STATE.subTab's own stat grid (see renderLibraryStatGrid).
    // Only meaningful once the albums list is scoped to one artist (a mixed
    // list of albums from many artists has no single "how many tracks" to show).
    extraStats(scope){
      if(!LIBRARY_STATE.filterArtist) return null;
      const trackCount = new Set(scope.map(r=>trackKey(r.ca, r.ct))).size;
      return [[fmtNum(trackCount), 'tracks']];
    },
    scrobbleTotal: (scope, filtered) => filtered ? scope.length : null,
    title: it => formatAlbumTitle(it.artist, it.album),
    sub: it => it.artist,
    count: it => fmtNum(it.count),
    onClick(it){
      LIBRARY_STATE.filterAlbumKey = it.key;
      LIBRARY_STATE.filterAlbumLabel = formatAlbumTitle(it.artist, it.album);
      LIBRARY_STATE.subTab = 'tracks';
    }
  },
  tracks: {
    label: 'tracks',
    itemType: 'track',
    buildRows(scope){
      const albumByTrack = {};
      scope.forEach(r=>{
        const k = trackKey(r.ca, r.ct);
        if(!albumByTrack[k] && r.cal) albumByTrack[k] = r.cal;
      });
      return topTracksOf(scope, Infinity, albumByTrack);
    },
    matchFields: it => [...trackSearchNames(it.artist, it.track), ...artistSearchNames(it.artist), ...albumSearchNames(it.artist, it.album)],
    scrobbleTotal: (scope, filtered) => filtered ? scope.length : null,
    title: it => it.track,
    sub: it => it.artist,
    detail: it => it.album ? formatAlbumTitle(it.artist, it.album) : '',
    count: it => fmtNum(it.count),
    onClick(it){
      LIBRARY_STATE.filterTrackKey = trackKey(it.artist, it.track);
      LIBRARY_STATE.filterTrackLabel = it.track;
      LIBRARY_STATE.subTab = 'scrobbles';
    }
  },
  scrobbles: {
    label: 'scrobbles',
    itemType: 'track',
    clickable: false,
    buildRows(scope){
      return scope.slice().sort((a,b)=>b.date-a.date);
    },
    matchFields: it => [...scrobbleTrackNames(it), ...artistSearchNames(it.artist), ...scrobbleAlbumNames(it)],
    // everything matchFields reads is determined by the scrobbled spelling
    searchKey: it => it.artist + '\u0001' + it.album + '\u0001' + it.track,
    scrobbleTotal: () => null,
    title: it => canonicalTrackName(it.artist, it.track),
    sub: it => canonicalArtistName(it.artist),
    detail: it => it.album ? formatAlbumTitle(it.artist, it.album) : '',
    count: it => fmtDateTime(it.date)
  }
};

// ---------- the Library list's view ----------
// Typing in the search box changes only the search text, so everything else
// about the list -- the filtered scrobbles, the rows built from them, and the
// text each row is searched against -- is built once per combination of
// sub-tab, date range and filters and reused across keystrokes. The cache key is
// every LIBRARY_STATE field except the few that don't change what the list
// contains, so a filter added to LIBRARY_STATE later invalidates it by itself.
const LIBRARY_VIEW_IGNORED = new Set(['searchQuery', 'page', '_searchTyping']);
const LIBRARY_VIEW_CACHE_SIZE = 6;   // a few sub-tabs' worth, so flipping between them is instant
const LIBRARY_VIEWS = new Map();

function libraryView(){
  const key = JSON.stringify([libraryDateBounds()].concat(
    Object.keys(LIBRARY_STATE).filter(k => !LIBRARY_VIEW_IGNORED.has(k)).sort().map(k => [k, LIBRARY_STATE[k]])));
  let view = LIBRARY_VIEWS.get(key);
  if(view){ LIBRARY_VIEWS.delete(key); }       // re-inserted below so the most recently used is last
  else {
    const cfg = LIBRARY_SUBTAB_CONFIG[LIBRARY_STATE.subTab];
    // Date range first, then the drill-down filters on top of it.
    const dated = applyLibraryDateFilter(ENRICHED);
    const drilled = applyLibraryDrillFilters(dated.scope, dated.bounds);
    const filtered = !!dated.bounds || drilled.filtered;
    view = {
      cfg, filtered, scope: drilled.scope,
      kind: libraryKindLabel(), datePhrase: dated.phrase, filterPhrase: drilled.phrase,
      rows: cfg.buildRows(drilled.scope),
      extraStats: cfg.extraStats ? cfg.extraStats(drilled.scope, filtered) : null,
      scrobbleTotal: cfg.scrobbleTotal(drilled.scope, filtered),
      texts: null                              // built the first time something is searched
    };
    if(LIBRARY_VIEWS.size >= LIBRARY_VIEW_CACHE_SIZE) LIBRARY_VIEWS.delete(LIBRARY_VIEWS.keys().next().value);
  }
  LIBRARY_VIEWS.set(key, view);
  return view;
}

// One lowercase string per row holding everything a search can match: the fields
// the row shows or is known by (aliases included) plus the sub-tab's extras.
// Fields are joined with \u0001, which a typed query can't contain, so a
// query can never match across two fields.
function libraryViewTexts(view){
  const cfg = view.cfg;
  const extrasFor = cfg.searchExtras ? cfg.searchExtras(view.scope) : null;
  const shared = new Map();
  return view.rows.map(it=>{
    const key = cfg.searchKey ? cfg.searchKey(it) : null;
    if(key !== null && shared.has(key)) return shared.get(key);
    const fields = cfg.matchFields(it).concat(extrasFor ? extrasFor(it) : []);
    const text = fields.filter(Boolean).map(String).join('\u0001').toLowerCase();
    if(key !== null) shared.set(key, text);
    return text;
  });
}

function libraryRowsMatching(view, q){
  const nq = normalizeSearchQuery(q);
  if(!nq) return view.rows;
  if(!view.texts) view.texts = libraryViewTexts(view);
  return view.rows.filter((it, i) => view.texts[i].includes(nq));
}

// Renders the current sub-tab's row list from its (cached) view: applies the
// search filter, updates the stat grid, paginates, builds each <li> from the
// sub-tab's config, and (for drill-down sub-tabs) wires up row clicks.
function renderLibraryRows(view, q){
  const cfg = view.cfg;
  const clickable = cfg.clickable !== false;

  const rows = libraryRowsMatching(view, q);

  renderLibraryStatGrid(cfg.label, rows.length, view.extraStats, view.scrobbleTotal);
  const {pageRows, start} = paginateLibraryRows(rows);
  const listEl = document.getElementById('libraryList');
  listEl.innerHTML = pageRows.map((it,i)=>{
    const detail = cfg.detail ? (cfg.detail(it) || '') : '';
    return `
      <li${clickable ? ` class="lib-row" data-idx="${start+i}"` : ''}>
        <span class="rank-num">${String(start+i+1).padStart(3,'0')}</span>
        ${artThumbHtml(cfg.itemType, it)}
        <div class="rank-main">
          <div class="rank-title">${esc(cfg.title(it))}</div>
          <div class="rank-sub">${esc(cfg.sub(it)) || '&nbsp;'}</div>
          <div class="rank-detail">${esc(detail) || '&nbsp;'}</div>
        </div>
        <span class="rank-count">${cfg.count(it)}</span>
      </li>`;
  }).join('');
  bindArtThumbs(listEl);

  if(clickable){
    listEl.querySelectorAll('.lib-row').forEach(row=>{
      row.addEventListener('click', ()=>{
        const it = rows[Number(row.dataset.idx)];
        // Drilling down narrows the list further; the search text stays, so the
        // next list is still filtered by it (and clearing it is one click away).
        cfg.onClick(it);
        LIBRARY_STATE.page = 0;
        renderLibraryTab();
      });
    });
  }
}

// Keeps the Library tab's controls (sub-tab buttons, search box, date-range
// inputs) in step with LIBRARY_STATE.
function syncLibraryControls(){
  document.querySelectorAll('#librarySubNav .seg-btn').forEach(b=>{
    b.classList.toggle('active', b.dataset.subtab===LIBRARY_STATE.subTab);
  });

  const searchEl = document.getElementById('librarySearch');
  if(searchEl){
    if(searchEl.value !== LIBRARY_STATE.searchQuery) searchEl.value = LIBRARY_STATE.searchQuery;
    // Same placeholder for every sub-tab -- search always spans artists/albums/tracks.
    searchEl.placeholder = 'Search artists, albums, or tracks…';
  }

  const presetEl = document.getElementById('libraryDatePreset');
  if(presetEl && presetEl.value !== (LIBRARY_STATE.datePreset || 'all')){
    presetEl.value = LIBRARY_STATE.datePreset || 'all';
  }
  const customWrap = document.getElementById('libraryDateCustom');
  if(customWrap) setVisible(customWrap, LIBRARY_STATE.datePreset === 'custom', 'flex');
  const fromEl = document.getElementById('libraryDateFrom');
  const toEl = document.getElementById('libraryDateTo');
  if(fromEl && LIBRARY_STATE.dateFrom && fromEl.value !== LIBRARY_STATE.dateFrom) fromEl.value = LIBRARY_STATE.dateFrom;
  if(toEl && LIBRARY_STATE.dateTo && toEl.value !== LIBRARY_STATE.dateTo) toEl.value = LIBRARY_STATE.dateTo;
}

// What the "Showing ..." notice calls each sub-tab's rows. With the
// discoveries filter on, the scrobbles tab reads as "scrobbles of newly
// discovered tracks" rather than "newly discovered scrobbles".
const LIBRARY_KIND_LABELS = {
  plain: {
    artists: 'artists', albums: 'albums', tracks: 'tracks', scrobbles: 'scrobbles of tracks'
  },
  discoveries: {
    artists: 'newly discovered artists', albums: 'newly discovered albums',
    tracks: 'newly discovered tracks', scrobbles: 'scrobbles of newly discovered tracks'
  }
};
function libraryKindLabel(){
  if(LIBRARY_STATE.filterDiscoveries){
    return LIBRARY_KIND_LABELS.discoveries[LIBRARY_STATE.subTab] || 'newly discovered results';
  }
  return LIBRARY_KIND_LABELS.plain[LIBRARY_STATE.subTab] || 'results';
}

// Narrows `scope` to the active date range. Returns the narrowed scope, the
// range's bounds (null when no range is active) and the phrase describing it
// for the notice (null when there is none).
function applyLibraryDateFilter(scope){
  const bounds = libraryDateBounds();
  if(!bounds) return { scope, bounds: null, phrase: null };
  if(bounds.from) scope = scope.filter(r => r.dateStr >= bounds.from);
  if(bounds.to) scope = scope.filter(r => r.dateStr <= bounds.to);
  let phrase;
  if(LIBRARY_STATE.datePreset === 'custom'){
    phrase = fmtLibraryDateRangePhrase(bounds.from, bounds.to);
  } else {
    const labels = {7:'Last 7 days',30:'Last 30 days',90:'Last 90 days',180:'Last 180 days',365:'Last 365 days'};
    phrase = `in <b>${labels[LIBRARY_STATE.datePreset] || LIBRARY_STATE.datePreset}</b>`;
  }
  return { scope, bounds, phrase };
}

// For the discoveries filter: where to find each sub-tab's "first ever
// scrobbled" record (an index on GLOBAL_FIRST) and how to key a scrobble into
// it. Tracks and scrobbles share the track index.
const LIBRARY_FIRST_SEEN = {
  artists:   { index: 'firstArtist', keyOf: r => r.ca },
  albums:    { index: 'firstAlbum',  keyOf: r => albumKey(r) },
  tracks:    { index: 'firstTrack',  keyOf: r => trackKey(r.ca, r.ct) },
  scrobbles: { index: 'firstTrack',  keyOf: r => trackKey(r.ca, r.ct) }
};

// Applies every drill-down filter that is valid for the current sub-tab.
// Country (from map) applies on every sub-tab; artist → albums/tracks/scrobbles;
// album → tracks/scrobbles; track → scrobbles. `bounds` is the active date
// range, which the discoveries filter also needs. Returns the narrowed scope,
// whether any of these narrowed it, and the phrase describing them for the
// notice (null when none applied).
function applyLibraryDrillFilters(scope, bounds){
  const parts = [];
  let filtered = false;

  if(LIBRARY_STATE.filterCountryIso){
    const iso = LIBRARY_STATE.filterCountryIso;
    scope = scope.filter(r => artistMatchesCountryIso(r.na, iso));
    filtered = true;
    const label = LIBRARY_STATE.filterCountryLabel || iso;
    parts.push(`from <b>${esc(label)}</b>`);
  }
  if(LIBRARY_STATE.filterDecade != null){
    const dec = LIBRARY_STATE.filterDecade;
    scope = scope.filter(r => scrobbleMatchesDecade(r, dec));
    filtered = true;
    parts.push(`from the <b>${dec}s</b>`);
  }
  if(LIBRARY_STATE.filterDiscoveries){
    const inRange = (dateStr) => {
      if(!dateStr) return false;
      if(bounds && bounds.from && dateStr < bounds.from) return false;
      if(bounds && bounds.to && dateStr > bounds.to) return false;
      return true;
    };
    const spec = LIBRARY_FIRST_SEEN[LIBRARY_STATE.subTab];
    if(spec){
      scope = scope.filter(r => {
        const first = GLOBAL_FIRST && GLOBAL_FIRST[spec.index][spec.keyOf(r)];
        return first && inRange(first.dateStr);
      });
    }
    filtered = true;
  }
  if(LIBRARY_STATE.filterArtist && LIBRARY_STATE.subTab !== 'artists'){
    const na = artistMatchKey(LIBRARY_STATE.filterArtist);
    scope = scope.filter(r => artistMatchKey(r.artist) === na);
    filtered = true;
    parts.push(`by <b>${esc(canonicalArtistName(LIBRARY_STATE.filterArtist))}</b>`);
  }
  if(LIBRARY_STATE.filterAlbumKey && (LIBRARY_STATE.subTab === 'tracks' || LIBRARY_STATE.subTab === 'scrobbles')){
    scope = scope.filter(r=>albumKey(r)===LIBRARY_STATE.filterAlbumKey);
    filtered = true;
    parts.push(`from <b>${esc(LIBRARY_STATE.filterAlbumLabel)}</b>`);
  }
  if(LIBRARY_STATE.filterTrackKey && LIBRARY_STATE.subTab === 'scrobbles'){
    const [fa, ft] = splitKey(LIBRARY_STATE.filterTrackKey);
    const nfa = artistMatchKey(fa), nft = normTrack(canonicalTrackName(fa, ft));
    scope = scope.filter(r=>r.na===nfa && r.nt===nft);
    parts.push(`matching <b>${esc(LIBRARY_STATE.filterTrackLabel)}</b>`);
  }
  return { scope, filtered, phrase: parts.length ? parts.join(' ') : null };
}

// The "Showing ... · click to clear" banner above the list.
function renderLibraryFilterNotice(kind, datePhrase, filterPhrase, q){
  const notice = document.getElementById('libraryFilterNotice');
  if(!(datePhrase || filterPhrase || q)){
    setVisible(notice, false);
    notice.onclick = null;
    return;
  }
  // Sub-tab words stay lowercase; only proper nouns are capitalized.
  let head = `Showing ${kind}`;
  if(datePhrase) head += ` ${datePhrase}`;
  const tail = [];
  if(filterPhrase) tail.push(filterPhrase);
  if(q){
    const qEsc = esc(q);
    if(!(filterPhrase && filterPhrase.toLowerCase().includes(qEsc.toLowerCase()))){
      tail.push(`matching <b>${qEsc}</b>`);
    }
  }
  setVisible(notice, true);
  notice.innerHTML = head + (tail.length ? ' ' + tail.join(' ') : '') + ' &nbsp;·&nbsp; click to clear';
  notice.onclick = clearLibraryFilter;
}

// The thumbnail beside the banner for the most specific drill-down filter
// (track, else album, else artist).
function renderLibraryFilterArt(){
  const artEl = document.getElementById('libraryFilterArt');
  if(!artEl) return;
  let artHtml = '';
  if(LIBRARY_STATE.filterTrackKey){
    const [fa, ft] = splitKey(LIBRARY_STATE.filterTrackKey);
    artHtml = artThumbHtml('track', { artist: fa, track: ft });
  } else if(LIBRARY_STATE.filterAlbumKey){
    const d = albumDisplay(LIBRARY_STATE.filterAlbumKey);
    artHtml = artThumbHtml('album', { artist: d.artist, album: d.album });
  } else if(LIBRARY_STATE.filterArtist){
    artHtml = artThumbHtml('artist', { artist: LIBRARY_STATE.filterArtist });
  }
  if(artHtml){
    artEl.style.display = 'flex';
    artEl.innerHTML = artHtml;
    bindArtThumbs(artEl);
  } else {
    setVisible(artEl, false);
    artEl.innerHTML = '';
  }
}

function renderLibraryTab(){
  clearTimeout(librarySearchTimer);   // a redraw is happening now, so a pending search redraw is redundant
  syncLibraryControls();

  const q = (LIBRARY_STATE.searchQuery || '').trim();
  const view = libraryView();

  renderLibraryFilterNotice(view.kind, view.datePhrase, view.filterPhrase, q);
  renderLibraryFilterArt();
  renderLibraryRows(view, q);

  if(!LIBRARY_STATE._searchTyping){
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  LIBRARY_STATE._searchTyping = false;
}

// ============================================================
// LIBRARY CHECK -- the status button in the page's top-right corner
// ============================================================
// Compares your scrobbles with library_data.json and checks the library file
// itself. The result shows as a button: red with a count when something needs
// attention, quiet when everything matches. Clicking it opens a popup listing
// what to fix; scrobbles that have no library match are clickable and open the
// Library tab on that artist/album/track.

const HEALTH_PREVIEW = 8;        // items shown per section before "Show N more"
let LIBRARY_HEALTH_ACTIONS = []; // click handlers for the popup's rows, by index

// Returns null when there is no library, else
// {total, sections:[{group, id, title, hint, items:[{text, sub, detail, go}]}], scrobbles, counts}
function computeLibraryHealth(){
  if(!hasLibraryData() || !LIBRARY || !Array.isArray(LIBRARY.artists)) return null;
  const plays = n => `${fmtNum(n)} play${n === 1 ? '' : 's'}`;
  const byPlays = (a, b) => b.plays - a.plays || String(a.text).localeCompare(String(b.text));
  const push = (map, key, entry) => { (map[key] = map[key] || []).push(entry); };
  const dupes = map => Object.values(map).filter(v => v.length > 1);

  // ---- scrobbles that match nothing in the library
  const unmatched = { artists: {}, tracks: {}, albums: {} };
  const note = (bucket, key, info) => {
    const e = bucket[key] || (bucket[key] = Object.assign({ plays: 0 }, info));
    e.plays++;
  };
  // Each scrobble already carries its normalized keys, resolved through the alias
  // registries when it was enriched (r.na for the artist, r.nt for the track,
  // r.nal for the album), so a match is a direct lookup.
  ENRICHED.forEach(r=>{
    // An artist the library doesn't know covers all of their tracks and albums too.
    if(!ARTIST_ALIASES[r.na]){
      note(unmatched.artists, r.ca, { artist: r.ca });
      return;
    }
    if(!TRACK_META[joinKey(r.na, r.nt)]){
      note(unmatched.tracks, trackKey(r.ca, r.track), { artist: r.ca, track: r.track, album: r.album });
    }
    // An album is known if this artist (or a co-credited one) lists it, or any
    // artist lists one with the same title.
    if(r.album && !ALBUM_ALIASES[joinKey(r.na, r.nal)] && !ALBUM_BY_TITLE[r.nal]){
      const key = albumKeyFor(r.na, r.nal);
      note(unmatched.albums, key, { artist: r.ca, album: r.album, key });
    }
  });
  const artistItems = Object.values(unmatched.artists).map(e => ({ plays: e.plays, text: e.artist, detail: plays(e.plays),
    go: () => goToLibrary('artist', { artist: e.artist }) })).sort(byPlays);
  const trackItems = Object.values(unmatched.tracks).map(e => ({ plays: e.plays, text: `${e.artist} – ${e.track}`,
    sub: e.album ? `on ${e.album}` : '', detail: plays(e.plays),
    go: () => goToLibrary('track', { artist: e.artist, track: e.track }) })).sort(byPlays);
  const albumItems = Object.values(unmatched.albums).map(e => ({ plays: e.plays, text: `${e.artist} – ${e.album}`, detail: plays(e.plays),
    go: () => goToLibrary('album', { artist: e.artist, album: e.album, key: e.key }) })).sort(byPlays);

  // ---- problems inside library_data.json itself
  const artistOwners = {};
  const noLength = [], noCountry = [], dupAlbums = [], dupTracks = [];
  // An album credited to several artists (otherArtists) is listed under each of
  // them in the file, but it is one album: group the entries by album key.
  const albums = {};
  let trackCount = 0;
  LIBRARY.artists.forEach(a=>{
    new Set(aliasForms(a.artist, a.aliases).map(normArtist).filter(Boolean)).forEach(k => push(artistOwners, k, a.artist));
    if(!a.artistCountry) noCountry.push({ text: a.artist });
    const albumOwners = {}, trackOwners = {};
    (a.albums || []).forEach(al=>{
      const rec = albums[albumKeyFor(normArtist(a.artist), normAlbum(al.album))]
        || (albums[albumKeyFor(normArtist(a.artist), normAlbum(al.album))] = { title: al.album, artists: [], noYear: [] });
      rec.artists.push(a.artist);
      if(!Number(al.year)) rec.noYear.push(a.artist);
      new Set(aliasForms(al.album, al.aliases).map(normAlbum).filter(Boolean)).forEach(k => push(albumOwners, k, al.album));
      (al.tracks || []).forEach(t=>{
        trackCount++;
        new Set(aliasForms(t.title, t.aliases).map(normTrack).filter(Boolean)).forEach(k => push(trackOwners, k, { title: t.title, album: al.album }));
        if(!parseLength(t.length)) noLength.push({ text: `${a.artist} – ${t.title}`, sub: `on ${al.album}`, detail: t.length ? `"${t.length}"` : 'missing' });
      });
    });
    dupes(albumOwners).forEach(v => dupAlbums.push({ text: `${a.artist} – ${v.join(' / ')}` }));
    dupes(trackOwners).forEach(v => dupTracks.push({ text: `${a.artist} – ${v.map(x => x.title).join(' / ')}`,
      sub: 'on ' + Array.from(new Set(v.map(x => x.album))).join(' and ') }));
  });
  const dupArtists = dupes(artistOwners).map(v => ({ text: v.join(' / ') }));
  const noYear = Object.values(albums).filter(rec => rec.noYear.length).map(rec => {
    const people = Array.from(new Set(rec.artists));
    return people.length > 1
      ? { text: `Various Artists – ${rec.title}`, sub: `no year in the entries for ${Array.from(new Set(rec.noYear)).join(', ')}` }
      : { text: `${people[0]} – ${rec.title}` };
  });

  const sections = [];
  const add = (group, id, title, hint, items) => { if(items.length) sections.push({ group, id, title, hint, items }); };
  add('scrobbles', 'artists', 'Artists', 'Not in library_data.json. Add them, or add this spelling as an alias of an artist you already have.', artistItems);
  add('scrobbles', 'tracks', 'Tracks', 'The artist is in the library but this track isn\'t. Add it to its album, or add the spelling as an alias of the matching track.', trackItems);
  add('scrobbles', 'albums', 'Albums', 'The artist is in the library but this album isn\'t. Add it, or add the spelling as an alias of the matching album.', albumItems);
  add('file', 'dupArtists', 'Artists listed twice', 'The same name (or an alias) is used by more than one entry, so only one of them is used.', dupArtists);
  add('file', 'dupAlbums', 'Albums listed twice', 'The same title (or an alias) appears more than once for an artist, so only one entry is used.', dupAlbums);
  add('file', 'dupTracks', 'Tracks listed twice', 'The same title (or an alias) appears more than once for an artist, so only one entry is used.', dupTracks);
  add('file', 'noYear', 'Albums with no release year', 'Release years feed the decade chart and the fingerprint.', noYear);
  add('file', 'noLength', 'Tracks with no valid length', 'Lengths feed listening time. Use m:ss, for example "3:45".', noLength);
  add('file', 'noCountry', 'Artists with no country', 'Countries feed the artist map and Canadian content.', noCountry);
  return {
    total: sections.reduce((n, s) => n + s.items.length, 0), sections, scrobbles: ENRICHED.length,
    counts: { artists: LIBRARY.artists.length, albums: Object.keys(albums).length, tracks: trackCount }
  };
}

const HEALTH_GROUP_TITLES = { scrobbles: 'Scrobbles not matched in your library', file: 'Problems in library_data.json' };

function libraryHealthPanelHtml(h){
  LIBRARY_HEALTH_ACTIONS = [];
  const head = '<div class="health-head"><b>Library check</b></div>';
  if(!h.total){
    return head + `<p class="health-ok">Everything matches. ${fmtNum(h.scrobbles)} scrobbles checked against ${fmtNum(h.counts.tracks)} tracks, ${fmtNum(h.counts.albums)} albums and ${fmtNum(h.counts.artists)} artists in library_data.json.</p>`;
  }
  let html = head + `<p class="health-sum">${fmtNum(h.total)} thing${h.total === 1 ? '' : 's'} to look at.</p>`;
  let lastGroup = null;
  h.sections.forEach(s=>{
    if(s.group !== lastGroup){ html += `<div class="health-group">${HEALTH_GROUP_TITLES[s.group]}</div>`; lastGroup = s.group; }
    const rows = s.items.map((it, i)=>{
      const inner = `<span class="hi-main">${esc(it.text)}${it.sub ? `<small>${esc(it.sub)}</small>` : ''}</span>` + (it.detail ? `<span class="hi-detail">${esc(it.detail)}</span>` : '');
      const extra = i >= HEALTH_PREVIEW ? ' health-extra' : '';
      if(it.go){
        LIBRARY_HEALTH_ACTIONS.push(it.go);
        return `<li class="${extra.trim()}"><button type="button" class="health-item" data-health-go="${LIBRARY_HEALTH_ACTIONS.length - 1}" title="Open in Library">${inner}</button></li>`;
      }
      return `<li class="${extra.trim()}"><div class="health-item">${inner}</div></li>`;
    }).join('');
    const hidden = s.items.length - HEALTH_PREVIEW;
    html += `<section class="health-sec" data-health-sec="${s.id}"><h4>${esc(s.title)} <span class="health-count">${fmtNum(s.items.length)}</span></h4>` +
      `<p class="health-hint">${esc(s.hint)}</p><ul>${rows}</ul>` +
      (hidden > 0 ? `<button type="button" class="health-more" data-health-more="${hidden}">Show ${fmtNum(hidden)} more</button>` : '') + '</section>';
  });
  return html;
}

function setLibraryHealthOpen(open){
  setVisible('libraryHealthPanel', open);
  document.getElementById('libraryHealthBtn').setAttribute('aria-expanded', open ? 'true' : 'false');
}

// Computes the check, sets the button's state, and wires up opening/closing.
function initLibraryHealth(){
  const root = document.getElementById('libraryHealth');
  if(!root) return;
  const h = computeLibraryHealth();
  setVisible(root, !!h);
  if(!h) return;

  const btn = document.getElementById('libraryHealthBtn');
  const badge = document.getElementById('libraryHealthBadge');
  const panel = document.getElementById('libraryHealthPanel');
  root.classList.toggle('has-issues', h.total > 0);
  setVisible(badge, h.total > 0, 'block');
  badge.textContent = !h.total ? '' : (h.total > 99 ? '99+' : String(h.total));
  const label = h.total ? `Library check: ${h.total} thing${h.total === 1 ? '' : 's'} to look at` : 'Library check: everything matches';
  btn.setAttribute('aria-label', label);
  btn.title = label;
  document.getElementById('libraryHealthScroll').innerHTML = libraryHealthPanelHtml(h);

  btn.addEventListener('click', ()=> setLibraryHealthOpen(panel.style.display === 'none'));
  // Click anywhere else, or press Escape, to close.
  document.addEventListener('click', e=>{ if(!root.contains(e.target)) setLibraryHealthOpen(false); });
  document.addEventListener('keydown', e=>{
    if(e.key === 'Escape' && panel.style.display !== 'none'){ setLibraryHealthOpen(false); btn.focus(); }
  });
  panel.addEventListener('click', e=>{
    const go = e.target.closest('[data-health-go]');
    if(go){
      setLibraryHealthOpen(false);
      LIBRARY_HEALTH_ACTIONS[Number(go.dataset.healthGo)]();
      return;
    }
    const more = e.target.closest('[data-health-more]');
    if(more){
      const sec = more.closest('.health-sec');
      const open = sec.classList.toggle('expanded');
      more.textContent = open ? 'Show fewer' : `Show ${fmtNum(Number(more.dataset.healthMore))} more`;
    }
  });
}

boot();