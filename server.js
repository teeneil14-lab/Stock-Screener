const zlib = require('zlib');
const http  = require('http');
const https = require('https');
const fs    = require('fs');
const path  = require('path');
const { URL, URLSearchParams } = require('url');
const pdfParse = require('pdf-parse');

const PORT = process.env.PORT || 3000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript',
  '.css':  'text/css',
  '.txt':  'text/plain',
  '.json': 'application/json',
  '.png':  'image/png',
};

// ─── Response cache ──────────────────────────────────────────────────────────
// Caches Yahoo Finance chart responses for 5 minutes so re-scans are instant.
const yfCache    = new Map();
const CACHE_TTL  = 5 * 60 * 1000; // 5 minutes

function getCached(key) {
  const entry = yfCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL) { yfCache.delete(key); return null; }
  return entry;
}
function setCache(key, status, body) {
  yfCache.set(key, { ts: Date.now(), status, body });
}

// ─── Market report (Golden Hotpot HQ) proxy ──────────────────────────────────
// Scrapes the daily trading-report site for that date's US Macro/Company news
// slides. Each archived page embeds its full data as `const REPORT = {...};`
// inline in the HTML — no JS rendering needed, just fetch + regex + JSON.parse.
const marketReportCache = new Map(); // key = 'YYYY-MM-DD', value = { ts, data }
const MARKET_REPORT_TTL = 30 * 60 * 1000; // 30 minutes
const MARKET_REPORT_HOST = 'trading-slides-site-production.up.railway.app';

async function fetchMarketReport(dateStr) {
  const cached = marketReportCache.get(dateStr);
  if (cached && Date.now() - cached.ts < MARKET_REPORT_TTL) return cached.data;

  const reportUrl = `https://${MARKET_REPORT_HOST}/archive/${dateStr}.html`;
  const raw = await rawHttpsGet({
    hostname: MARKET_REPORT_HOST,
    path: `/archive/${dateStr}.html`,
    headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'text/html' },
  });

  let data;
  if (raw.status === 404) {
    data = { found: false };
  } else if (raw.status !== 200) {
    throw new Error(`HTTP ${raw.status}`);
  } else {
    const m = raw.body.match(/const REPORT = (\{.*\});/);
    if (!m) throw new Error('REPORT data not found in page');
    const parsed = JSON.parse(m[1]);
    data = {
      found: true,
      date: parsed.report_date || dateStr,
      reportUrl,
      macroNews: (parsed.slide4_us_macro || {}).macro_news || [],
      companyNews: (parsed.slide5_us_company || {}).company_news || [],
    };
  }

  marketReportCache.set(dateStr, { ts: Date.now(), data });
  return data;
}

// ─── PSE EOD PDF scraper ─────────────────────────────────────────────────────

const pseCache = new Map(); // key = 'YYYY-MM-DD', value = { ts, stocks }
const PSE_TTL  = 60 * 60 * 1000; // 1 hour

// ── Persistent history (pse_history.json) ────────────────────────────────────
const PSE_HIST_FILE = path.join(__dirname, 'pse_history.json');
const PSE_HISTORY_MAX_DAYS = 730; // ~2 years — history is only ever appended to, so trim it here

// In-memory history: { dates: string[], stocks: { [sym]: { name, days: { [date]: [o,h,l,c,v,val,nf] } } } }
// (Sector/PSEi data is NOT stored here — see refreshPSESectorRolling() in screener.html,
// which keeps its own rolling window client-side from /api/pse/sectors.)
let pseHistory = { dates: [], stocks: {} };

// Build state (one concurrent build allowed)
let pseBuild = { running: false, total: 0, done: 0, failed: 0, latest: '' };

function loadPSEHistory() {
  try {
    const raw = fs.readFileSync(PSE_HIST_FILE, 'utf8');
    pseHistory = JSON.parse(raw);
    pseHistory.dates  = pseHistory.dates  || [];
    pseHistory.stocks = pseHistory.stocks || {};
    console.log(`[PSE history] Loaded: ${pseHistory.dates.length} days`);
    const beforeTrim = pseHistory.dates.length;
    trimPSEHistory();
    if (pseHistory.dates.length < beforeTrim) {
      console.log(`[PSE history] Trimmed to ${pseHistory.dates.length} days (max ${PSE_HISTORY_MAX_DAYS})`);
      savePSEHistory();
    }
  } catch { /* file doesn't exist yet */ }
}

function savePSEHistory() {
  try { fs.writeFileSync(PSE_HIST_FILE, JSON.stringify(pseHistory)); }
  catch (e) { console.error('[PSE history] Save failed:', e.message); }
}

// All weekdays (Mon–Fri) going back `days` calendar days from today
function pastWeekdays(calDays) {
  const result = [];
  const now = new Date();
  for (let i = calDays; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(now.getDate() - i);
    const dow = d.getDay();
    if (dow === 0 || dow === 6) continue; // skip weekends
    result.push(d.toISOString().split('T')[0]);
  }
  return result;
}

// Merge one day's parsed stocks into the history store
function mergeIntoPSEHistory(dateStr, stocks) {
  if (!pseHistory.dates.includes(dateStr)) pseHistory.dates.push(dateStr);
  for (const s of stocks) {
    if (!pseHistory.stocks[s.symbol])
      pseHistory.stocks[s.symbol] = { name: s.name, days: {} };
    // compact: [open, high, low, close, volume, value, netForeign]
    pseHistory.stocks[s.symbol].days[dateStr] =
      [s.open, s.high, s.low, s.close, s.volume, s.value, s.netForeign];
  }
}

// Drops days older than PSE_HISTORY_MAX_DAYS so the history file doesn't grow forever —
// mergeIntoPSEHistory only ever adds days, it never removes old ones on its own.
function trimPSEHistory() {
  if (pseHistory.dates.length <= PSE_HISTORY_MAX_DAYS) return;
  pseHistory.dates.sort();
  const cutoff = pseHistory.dates[pseHistory.dates.length - PSE_HISTORY_MAX_DAYS];
  pseHistory.dates = pseHistory.dates.filter(d => d >= cutoff);
  for (const sym of Object.keys(pseHistory.stocks)) {
    const days = pseHistory.stocks[sym].days;
    for (const d of Object.keys(days)) {
      if (d < cutoff) delete days[d];
    }
  }
}

async function runPSEHistoryBuild() {
  if (pseBuild.running) return;

  const targets = pastWeekdays(365);
  const missing = targets.filter(d => !pseHistory.dates.includes(d));

  if (missing.length === 0) {
    console.log('[PSE history] Already up to date');
    return;
  }

  pseBuild.running = true;
  pseBuild.total   = missing.length;
  pseBuild.done    = 0;
  pseBuild.failed  = 0;
  pseBuild.latest  = '';

  console.log(`[PSE history] Building: ${missing.length} days to fetch`);

  for (const dateStr of missing) {
    const result = await fetchPSEDay(dateStr);
    const stocks  = result ? result.stocks  : null;
    if (stocks && stocks.length > 0) {
      mergeIntoPSEHistory(dateStr, stocks);
    } else {
      pseBuild.failed++;
    }
    pseBuild.done++;
    pseBuild.latest = dateStr;

    if (pseBuild.done % 20 === 0) {
      savePSEHistory();
      console.log(`[PSE history] ${pseBuild.done}/${pseBuild.total} done`);
    }

    await new Promise(r => setTimeout(r, 300)); // polite delay
  }

  pseHistory.dates.sort();
  trimPSEHistory();
  savePSEHistory();
  pseBuild.running = false;
  console.log(`[PSE history] Build complete: ${pseHistory.dates.length} days total`);
}

// Rolling window of the most recent weekday dates, ending today — NOT anchored to the
// calendar Monday. That anchoring used to leave the window empty on Monday mornings
// (before Monday's own EOD report was published), producing "no data for the week yet"
// even though last Thu/Fri's reports were sitting right there. Looking back up to
// maxLookback calendar days lets it fall back onto the prior trading week automatically.
function pseWeekDays(n = 5, maxLookback = 14) {
  const now  = new Date();
  const days = [];
  for (let back = 0; days.length < n && back < maxLookback; back++) {
    const day = new Date(now);
    day.setDate(now.getDate() - back);
    const dow = day.getDay(); // 0=Sun … 6=Sat
    if (dow === 0 || dow === 6) continue; // skip weekends
    days.push(day.toISOString().split('T')[0]);
  }
  return days.reverse(); // oldest → newest
}

function pseDateLabel(dateStr) {
  // 'YYYY-MM-DD' → 'June 17, 2026'
  const months = ['January','February','March','April','May','June',
                  'July','August','September','October','November','December'];
  const [yr, mo, dd] = dateStr.split('-');
  return `${months[parseInt(mo) - 1]} ${dd}, ${yr}`;
}

function downloadBuffer(hostname, urlPath) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const req = https.get({ hostname, path: urlPath, headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      res.on('data', c => chunks.push(c));
      res.on('end',  () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('timeout')));
  });
}

function layoutPageRender(pageData) {
  return pageData.getTextContent({ normalizeWhitespace: false }).then(tc => {
    const rows = new Map();
    for (const item of tc.items) {
      if (!item.str) continue;
      const y = Math.round(item.transform[5] * 10) / 10;
      let rowKey = null;
      for (const k of rows.keys()) {
        if (Math.abs(k - y) <= 1.5) { rowKey = k; break; }
      }
      if (rowKey === null) { rowKey = y; rows.set(rowKey, []); }
      rows.get(rowKey).push({ x: item.transform[4], str: item.str, width: item.width || 0 });
    }
    const sortedRows = [...rows.entries()].sort((a, b) => b[0] - a[0]);
    const lines = [];
    for (const [, items] of sortedRows) {
      items.sort((a, b) => a.x - b.x);
      let line = '';
      let prevEnd = null;
      for (const item of items) {
        if (prevEnd !== null) {
          const gap = item.x - prevEnd;
          const spaces = Math.max(gap > 3 ? 2 : 1, Math.floor(gap / 6));
          line += ' '.repeat(Math.min(spaces, 20));
        }
        line += item.str;
        prevEnd = item.x + (item.width > 0 ? item.width : item.str.length * 5.5);
      }
      if (line.trim()) lines.push(line);
    }
    return lines.join('\n');
  });
}

function pdfToText(buf) {
  return pdfParse(buf, { pagerender: layoutPageRender, version: 'v2.0.550' })
    .then(data => data.text);
}


// ── Live sector index data from frames.pse.com.ph/indices ────────────────────
const PSE_FRAMES_TTL = 5 * 60 * 1000; // 5 minutes
let pseFramesCache = null; // { ts, sectors }

const PSE_FRAMES_SECTOR_MAP = {
  'PSEI': 'PSEi',
  'ALL':  'All Shares',
  'FIN':  'Financials',
  'IND':  'Industrials',
  'HDG':  'Holding Firms',
  'PRO':  'Property',
  'SVC':  'Services',
  'M-O':  'Mining & Oil',
};

async function fetchPSEFramesSectors() {
  if (pseFramesCache && Date.now() - pseFramesCache.ts < PSE_FRAMES_TTL)
    return pseFramesCache.sectors;

  const html = await new Promise((resolve, reject) => {
    const req = https.get({
      hostname: 'frames.pse.com.ph',
      path: '/indices',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html',
        'Referer': 'https://www.pse.com.ph/',
      },
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
  });

  const sectors = {};
  const modelRe = /id="([A-Z-]+)-model"[^>]+value="([^"]+)"/g;
  let m;
  while ((m = modelRe.exec(html)) !== null) {
    const name = PSE_FRAMES_SECTOR_MAP[m[1]];
    if (!name) continue;
    try {
      const jsonStr = m[2].replace(/&quot;/g, '"').replace(/&#x2B;/g, '+').replace(/&amp;/g, '&');
      const data = JSON.parse(jsonStr);
      const close = parseFloat(data.Value);
      const pctChange = parseFloat(data.PercentChange);
      if (!isNaN(close)) sectors[name] = { close, pctChange: isNaN(pctChange) ? null : pctChange };
    } catch (e) { /* skip */ }
  }
  if (Object.keys(sectors).length > 0)
    pseFramesCache = { ts: Date.now(), sectors };
  return sectors;
}

function parsePSELayout(text, dateStr) {
  const stocks    = [];
  const isTicker  = (s) => /^[A-Z][A-Z0-9]{0,5}$/.test(s);
  const parseNum  = (v) => {
    if (!v || v === '-') return null;
    const n = parseFloat(v.replace(/,/g, '').replace(/^\((.+)\)$/, '-$1'));
    return isNaN(n) ? null : n;
  };

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^\*|SECTOR TOTAL|Issue Name|The Philippine|Daily Quotation|MAIN BOARD|ETB BOARD/.test(trimmed)) continue;

    const parts = trimmed.split(/\s{2,}/);
    if (parts.length < 4) continue;
    const sym = parts[1];
    if (!isTicker(sym)) continue;

    // Values after the symbol: Bid Ask Open High Low Close Volume Value NetForeign
    const vals = parts.slice(2);
    if (vals.length < 6) continue;

    const close = parseNum(vals[5]);
    if (close == null) continue; // stock did not trade

    stocks.push({
      symbol:     sym,
      name:       parts[0].trim(),
      date:       dateStr,
      open:       parseNum(vals[2]),
      high:       parseNum(vals[3]),
      low:        parseNum(vals[4]),
      close,
      volume:     vals.length > 6 ? parseNum(vals[6]) : null,
      value:      vals.length > 7 ? parseNum(vals[7]) : null,
      netForeign: vals.length > 8 ? parseNum(vals[8]) : null,
    });
  }
  return stocks;
}

// Note: PSEi/sector index values are NOT parsed from this PDF — the EOD report's
// sector summary page parses unreliably and produced bogus % changes. Sector/PSEi
// data comes from fetchPSEFramesSectors() (live pse.com.ph indices) instead.
async function fetchPSEDay(dateStr) {
  const cached = pseCache.get(dateStr);
  if (cached && Date.now() - cached.ts < PSE_TTL)
    return { stocks: cached.stocks };

  const label    = pseDateLabel(dateStr);
  const urlPath  = `/market_report/${label.replace(/ /g, '%20').replace(/,/g, '%2C')}-EOD.pdf`;

  try {
    const buf    = await downloadBuffer('documents.pse.com.ph', urlPath);
    const text   = await pdfToText(buf);
    const stocks = parsePSELayout(text, dateStr);
    if (stocks.length > 0) pseCache.set(dateStr, { ts: Date.now(), stocks });
    console.log(`[PSE] ${dateStr}: ${stocks.length} stocks`);
    return { stocks };
  } catch (e) {
    console.log(`[PSE] ${dateStr}: skipped (${e.message})`);
    return null;
  }
}

// ─── Yahoo Finance crumb management ─────────────────────────────────────────
// YF's v8 chart API requires a "crumb" token (tied to a session cookie).
// We fetch one crumb at startup and refresh it every 25 minutes.

let _yfCrumb   = null;
let _yfCookie  = null;
let _yfCrumbTs = 0;
const CRUMB_TTL = 25 * 60 * 1000; // 25 min

function rawHttpsGet(opts) {
  return new Promise((resolve, reject) => {
    const req = https.get(opts, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end',  () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.setTimeout(14000, () => req.destroy(new Error('timeout')));
  });
}

async function refreshYFCrumb() {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

  // Strategy A — try the crumb endpoint directly (no cookie).
  // Works in many server environments where Yahoo doesn't enforce the consent flow.
  try {
    const r = await rawHttpsGet({
      hostname: 'query2.finance.yahoo.com',
      path: '/v1/test/getcrumb',
      headers: { 'User-Agent': UA, 'Accept': '*/*', 'Referer': 'https://finance.yahoo.com/' },
    });
    const crumb = r.body.trim();
    if (r.status === 200 && crumb && crumb !== 'Unauthorized' && crumb.length > 2) {
      _yfCrumb   = crumb;
      _yfCrumbTs = Date.now();
      console.log(`[YF crumb] OK (direct) — ${crumb.substring(0, 8)}…`);
      return;
    }
  } catch (e) { console.warn(`[YF crumb] direct attempt: ${e.message}`); }

  // Strategy B — get a lightweight page first to collect the session cookie,
  // then exchange it for a crumb.  We use the /robots.txt path which is tiny
  // and unlikely to trigger the large Set-Cookie header flood from the homepage.
  try {
    const r1 = await rawHttpsGet({
      hostname: 'finance.yahoo.com',
      path: '/robots.txt',
      headers: { 'User-Agent': UA, 'Accept': '*/*' },
    });
    const rawCookies = Array.isArray(r1.headers['set-cookie'])
      ? r1.headers['set-cookie']
      : (r1.headers['set-cookie'] ? [r1.headers['set-cookie']] : []);
    const cookie = rawCookies.map(c => c.split(';')[0]).join('; ');

    const r2 = await rawHttpsGet({
      hostname: 'query1.finance.yahoo.com',
      path: '/v1/test/getcrumb',
      headers: {
        'User-Agent': UA, 'Accept': '*/*',
        'Referer':    'https://finance.yahoo.com/',
        ...(cookie ? { 'Cookie': cookie } : {}),
      },
    });
    const crumb = r2.body.trim();
    if (r2.status === 200 && crumb && crumb !== 'Unauthorized' && crumb.length > 2) {
      _yfCrumb   = crumb;
      _yfCookie  = cookie || null;
      _yfCrumbTs = Date.now();
      console.log(`[YF crumb] OK (cookie flow) — ${crumb.substring(0, 8)}…`);
      return;
    }
    console.warn(`[YF crumb] cookie flow status=${r2.status}: ${r2.body.substring(0, 60)}`);
  } catch (e) { console.warn(`[YF crumb] cookie flow error: ${e.message}`); }

  // Strategy C — fc.yahoo.com sets the "A3" consent cookie that Yahoo's crumb
  // service actually checks; finance.yahoo.com/robots.txt (strategy B) doesn't
  // set any cookie at all in some network environments, which is why B silently
  // no-ops there. This is the flow that reliably works when B doesn't.
  try {
    const r1 = await rawHttpsGet({
      hostname: 'fc.yahoo.com',
      path: '/',
      headers: { 'User-Agent': UA, 'Accept': '*/*' },
    });
    const rawCookies = Array.isArray(r1.headers['set-cookie'])
      ? r1.headers['set-cookie']
      : (r1.headers['set-cookie'] ? [r1.headers['set-cookie']] : []);
    const cookie = rawCookies.map(c => c.split(';')[0]).join('; ');

    const r2 = await rawHttpsGet({
      hostname: 'query2.finance.yahoo.com',
      path: '/v1/test/getcrumb',
      headers: {
        'User-Agent': UA, 'Accept': '*/*',
        'Referer':    'https://finance.yahoo.com/',
        ...(cookie ? { 'Cookie': cookie } : {}),
      },
    });
    const crumb = r2.body.trim();
    if (r2.status === 200 && crumb && crumb !== 'Unauthorized' && crumb.length > 2) {
      _yfCrumb   = crumb;
      _yfCookie  = cookie || null;
      _yfCrumbTs = Date.now();
      console.log(`[YF crumb] OK (fc.yahoo.com flow) — ${crumb.substring(0, 8)}…`);
      return;
    }
    console.warn(`[YF crumb] fc.yahoo.com flow status=${r2.status}: ${r2.body.substring(0, 60)}`);
  } catch (e) { console.warn(`[YF crumb] fc.yahoo.com flow error: ${e.message}`); }

  console.warn('[YF crumb] All strategies failed — requests will proceed without crumb');
}

async function ensureCrumb() {
  if (!_yfCrumb || Date.now() - _yfCrumbTs > CRUMB_TTL) {
    await refreshYFCrumb();
  }
}

function yfHeaders() {
  const h = {
    'User-Agent':      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept':          'application/json, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer':         'https://finance.yahoo.com/',
  };
  if (_yfCookie) h['Cookie'] = _yfCookie;
  return h;
}

// ─── Yahoo Finance fundamentals (revenue / net income YoY growth) ───────────
// Fetched on-demand (single ticker for the open chart, or in bulk for the
// Watchlist Check tab) — fundamentals only change once a quarter so a long
// cache is safe and keeps this off the hot path of a full scan.
const _fundamentalsCache      = new Map();
const FUNDAMENTALS_CACHE_TTL  = 6 * 60 * 60 * 1000; // 6 hours

// Fetches + parses fundamentals for one ticker, sharing the cache above.
// Used by both the single-ticker route and the bulk route so there's only
// one place that knows how to talk to Yahoo's quoteSummary endpoint.
async function fetchOneFundamentals(ticker) {
  const cached = _fundamentalsCache.get(ticker);
  if (cached && Date.now() - cached.ts < FUNDAMENTALS_CACHE_TTL) return cached.data;

  try {
    const qs = new URLSearchParams({
      modules:   'financialData',
      formatted: 'false',
    });
    if (_yfCrumb) qs.set('crumb', _yfCrumb);
    const raw = await rawHttpsGet({
      hostname: 'query1.finance.yahoo.com',
      path:     `/v10/finance/quoteSummary/${encodeURIComponent(ticker)}?${qs}`,
      headers:  yfHeaders(),
    });

    const parsed = JSON.parse(raw.body);
    const fd = parsed?.quoteSummary?.result?.[0]?.financialData;
    const data = {
      revenueGrowth: (fd && typeof fd.revenueGrowth === 'number') ? fd.revenueGrowth : null,
      earningsGrowth: (fd && typeof fd.earningsGrowth === 'number') ? fd.earningsGrowth : null,
    };

    // Only cache a successful lookup — don't lock in nulls from a transient
    // crumb/auth failure (raw.status !== 200) for a full 6 hours.
    if (raw.status === 200 && fd) {
      _fundamentalsCache.set(ticker, { ts: Date.now(), data });
    }
    return data;
  } catch (e) {
    console.error(`[fundamentals] ${ticker}: ${e.message}`);
    return { revenueGrowth: null, earningsGrowth: null };
  }
}

// ─── Yahoo Finance chart proxy ───────────────────────────────────────────────
async function proxyYahoo(ticker, range, interval) {
  const cacheKey = `${ticker}|${range}|${interval}`;
  const cached   = getCached(cacheKey);
  if (cached) return { status: cached.status, body: cached.body };

  await ensureCrumb();

  return new Promise((resolve, reject) => {
    const qs = new URLSearchParams({
      range,
      interval,
      events:               'history',
      includeAdjustedClose: 'true',
    });
    if (_yfCrumb) qs.set('crumb', _yfCrumb);

    const options = {
      hostname: 'query1.finance.yahoo.com',
      path:     `/v8/finance/chart/${encodeURIComponent(ticker)}?${qs}`,
      headers:  yfHeaders(),
    };

    const req = https.get(options, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end',  () => {
        if (res.statusCode === 200) setCache(cacheKey, res.statusCode, body);
        resolve({ status: res.statusCode, body });
      });
    });

    req.on('error', reject);
    req.setTimeout(12000, () => req.destroy(new Error('Yahoo Finance request timed out')));
  });
}

// Extract just {t,c} bars from a raw Yahoo Finance chart response body
function parseYFBars(body) {
  try {
    const d      = JSON.parse(body);
    const result = d?.chart?.result?.[0];
    if (!result) return null;
    const ts     = result.timestamp || [];
    const closes = result.indicators?.quote?.[0]?.close || [];
    const meta   = result.meta || null;
    const bars   = [];
    for (let i = 0; i < ts.length; i++) {
      if (closes[i] == null) continue;
      bars.push({ t: ts[i] * 1000, c: closes[i] });
    }
    // Yahoo leaves today's still-forming daily bar with close:null while the market is
    // open, so the loop above drops it. Splice in a synthetic "today" bar from the live
    // quote here (server-side) so callers of this batch endpoint don't silently treat
    // yesterday as today — and also hand back `meta` so a caller can do its own check too.
    if (closes.length && closes[closes.length - 1] == null && typeof meta?.regularMarketPrice === 'number') {
      bars.push({ t: ts[ts.length - 1] * 1000, c: meta.regularMarketPrice });
    }
    return bars.length ? { bars, meta } : null;
  } catch { return null; }
}

// ─── My Picks in Supabase ────────────────────────────────────────────────────
// Routes:
//   GET  /api/picks/status    -> is Supabase connected? how many picks are stored?
//   GET  /api/picks           -> every stored pick (with chart data), grouped by setup
//   POST /api/picks/upsert    -> save/update a batch of picks   { picks: [ {setupId, ticker, starredAt, ...} ] }
//   POST /api/picks/delete    -> delete the picks removed in the browser { remove: [ {setupId, ticker, starredAt} ] }
// Accepts the full address (https://xxxx.supabase.co) or just the project ID (xxxx).
const _sbRaw = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_URL = !_sbRaw ? '' : /^https?:\/\//i.test(_sbRaw) ? _sbRaw : `https://${_sbRaw}.supabase.co`;
const SUPABASE_KEY = process.env.SUPABASE_SECRET_KEY || '';

function sbReady() { return !!(SUPABASE_URL && SUPABASE_KEY); }

function sb(method, restPath, body, extraHeaders = {}) {
  // Uses Node's built-in https module (Railway runs Node 16, which has no global fetch).
  return new Promise((resolve, reject) => {
    const u = new URL(`${SUPABASE_URL}/rest/v1/${restPath}`);
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request({
      method, hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search,
      headers: {
        apikey: SUPABASE_KEY,
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': payload.length } : {}),
        ...extraHeaders,
      },
    }, (r) => {
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (r.statusCode < 200 || r.statusCode >= 300) return reject(new Error(`Supabase ${r.statusCode}: ${text.slice(0, 300)}`));
        try { resolve(text ? JSON.parse(text) : null); } catch (e) { reject(e); }
      });
    });
    req.setTimeout(30000, () => req.destroy(new Error('Supabase request timed out')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Reads every row of a table, 500 at a time (Supabase caps one request at ~1000 rows).
async function sbSelectAll(table, query = '', columns = '*') {
  const out = [];
  for (let offset = 0; ; offset += 500) {
    const page = await sb('GET', `${table}?select=${columns}${query}&limit=500&offset=${offset}`);
    out.push(...page);
    if (page.length < 500) break;
  }
  return out;
}

function readJsonBody(req, limitBytes = 50 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limitBytes) { reject(new Error('Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

// POST JSON to the Apps Script web app. Apps Script answers a POST with a 302 to a
// googleusercontent URL that must be fetched with GET, so follow that redirect by hand.
function postToWebApp(urlStr, payload, hops = 0) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const data = JSON.stringify(payload);
    const r = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (resp) => {
      const chunks = [];
      resp.on('data', c => chunks.push(c));
      resp.on('end', () => {
        const loc = resp.headers.location;
        if (resp.statusCode >= 300 && resp.statusCode < 400 && loc) {
          if (hops > 4) return reject(new Error('Too many redirects'));
          const nu = new URL(loc, urlStr);
          const g = https.get({ hostname: nu.hostname, path: nu.pathname + nu.search }, (r2) => {
            const c2 = [];
            r2.on('data', c => c2.push(c));
            r2.on('end', () => resolve(Buffer.concat(c2).toString('utf8')));
          });
          g.on('error', reject);
          g.setTimeout(30000, () => g.destroy(new Error('Sheet timeout')));
          return;
        }
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
    });
    r.on('error', reject);
    r.setTimeout(30000, () => r.destroy(new Error('Sheet timeout')));
    r.write(data);
    r.end();
  });
}

async function handleUsSizingApi(req, res, reqUrl) {
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  const url = process.env.SHEET_WEBAPP_URL, token = process.env.SHEET_WEBAPP_TOKEN, key = process.env.US_SIZING_PUSH_KEY;
  if (!url || !token || !key) return send(503, { error: 'Sheet link not configured on the server (SHEET_WEBAPP_URL / SHEET_WEBAPP_TOKEN / US_SIZING_PUSH_KEY)' });
  if (req.method !== 'POST') return send(405, { error: 'POST only' });
  if (req.headers['x-us-sizing-key'] !== key) return send(401, { error: 'Wrong push key' });
  try {
    const body = await readJsonBody(req, 200 * 1024);
    let payload;
    if (reqUrl.pathname === '/api/us-sizing/sheet') {
      payload = { action: 'usSizingGet', token };
    } else {
      // Whitelist + validate: only these fields, only sane numbers, max 8 rows.
      const rows = (Array.isArray(body.rows) ? body.rows : []).slice(0, 8).map(r => ({
        ticker: String(r.ticker || '').toUpperCase().replace(/[^A-Z0-9.\-]/g, '').slice(0, 12),
        setup: String(r.setup || '').slice(0, 20),
        C: Number(r.C), D: Number(r.D), E: Number(r.E), F: Number(r.F), G: Number(r.G),
      })).filter(r => r.ticker && [r.C, r.D, r.E, r.F, r.G].every(v => Number.isFinite(v) && v > 0));
      if (!rows.length) return send(400, { error: 'No valid rows' });
      payload = { action: 'usSizingPush', token, dryRun: body.dryRun !== false, rows };
    }
    const text = await postToWebApp(url, payload);
    let json;
    try { json = JSON.parse(text); } catch { return send(502, { error: 'Sheet returned a non-JSON reply (is the Apps Script redeployed?)' }); }
    return send(json.ok === false ? 502 : 200, json);
  } catch (e) {
    console.error('[us-sizing]', e.message);
    return send(502, { error: e.message });
  }
}

async function handlePicksApi(req, res, reqUrl) {
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (!sbReady()) return send(503, { error: 'Supabase is not configured on the server' });

  const iso = ms => new Date(Number(ms)).toISOString();
  const msOf = t => Date.parse(t);
  const route = reqUrl.pathname;

  try {
    if (route === '/api/picks/status' && req.method === 'GET') {
      const rows = await sb('GET', 'picks?select=id&limit=1', undefined, { Prefer: 'count=exact', Range: '0-0' });
      return send(200, { connected: true, sample: rows.length });
    }

    if (route === '/api/picks' && req.method === 'GET') {
      // Charts of picks older than ~a month are left out: the page loads them on demand
      // (/api/picks/bars), which keeps a restore into a fresh browser small and quick.
      // ?full=1 returns everything.
      const full = reqUrl.searchParams.get('full') === '1';
      // ?charts=0 returns the pick list with no chart data (small and quick, for slow connections).
      const noCharts = reqUrl.searchParams.get('charts') === '0';
      const recentCut = encodeURIComponent(new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString());
      const [pickRows, barRows] = await Promise.all([
        sbSelectAll('picks', '&order=starred_at.asc'),
        noCharts
          ? sbSelectAll('pick_bars', '&order=ticker.asc,starred_at.asc',
              'ticker,starred_at,name:bars->>name,price:bars->price,sectorBonus:bars->sectorBonus,sectorName:bars->>sectorName')
          : sbSelectAll('pick_bars', full ? '' : `&starred_at=gte.${recentCut}`),
      ]);
      const barsByKey = new Map(barRows.map(b => [`${b.ticker}|${msOf(b.starred_at)}`, noCharts ? b : (b.bars || {})]));
      const picks = { 1: [], 2: [], ph: [] };
      pickRows.forEach(p => {
        const starredAt = msOf(p.starred_at);
        const b = barsByKey.get(`${p.ticker}|${starredAt}`) || {};
        (picks[p.setup_id] = picks[p.setup_id] || []).push({
          ticker: p.ticker, starredAt, setupId: p.setup_id === 'ph' ? 'ph' : Number(p.setup_id),
          score: p.score === null ? 0 : Number(p.score),
          tfNorm: p.tf_norm || {}, criteriaVector: p.criteria_vector || {},
          name: b.name, price: b.price,
          sectorBonus: b.sectorBonus || 0, sectorName: b.sectorName || '',
          dailyBars: b.dailyBars || [], weeklyBars: b.weeklyBars || [], monthlyBars: b.monthlyBars || [],
        });
      });
      return send(200, { app: 'cts-my-picks', version: 1, picks });
    }

    // One pick's full chart data, fetched on demand for old picks whose charts were removed from the browser.
    if (route === '/api/picks/bars' && req.method === 'GET') {
      const ticker = reqUrl.searchParams.get('ticker') || '';
      const starredAt = Number(reqUrl.searchParams.get('starredAt'));
      if (!ticker || !starredAt) return send(400, { error: 'ticker and starredAt are required' });
      const rows = await sb('GET', `pick_bars?select=bars&ticker=eq.${encodeURIComponent(ticker)}&starred_at=eq.${encodeURIComponent(iso(starredAt))}&limit=1`);
      if (!rows.length) return send(404, { error: 'No chart data stored for that pick' });
      const b = rows[0].bars || {};
      return send(200, { dailyBars: b.dailyBars || [], weeklyBars: b.weeklyBars || [], monthlyBars: b.monthlyBars || [] });
    }

    if (route === '/api/picks/upsert' && req.method === 'POST') {
      const { picks } = await readJsonBody(req);
      if (!Array.isArray(picks)) return send(400, { error: 'picks must be a list' });
      const pickRows = [], barMap = new Map();
      for (const p of picks) {
        if (!p || !p.ticker || !p.starredAt || p.setupId === undefined) continue;
        pickRows.push({
          setup_id: String(p.setupId), ticker: String(p.ticker), starred_at: iso(p.starredAt),
          score: p.score ?? null, tf_norm: p.tfNorm || {}, criteria_vector: p.criteriaVector || {},
        });
        // The same pick can arrive under two setups; keep whichever copy has more chart data.
        const prev = barMap.get(`${p.ticker}|${p.starredAt}`);
        const size = x => (x?.dailyBars?.length || 0) + (x?.weeklyBars?.length || 0) + (x?.monthlyBars?.length || 0);
        if (prev && size(prev.bars) >= size(p)) continue;
        barMap.set(`${p.ticker}|${p.starredAt}`, {
          ticker: String(p.ticker), starred_at: iso(p.starredAt), updated_at: new Date().toISOString(),
          bars: {
            name: p.name, price: p.price, sectorBonus: p.sectorBonus || 0, sectorName: p.sectorName || '',
            dailyBars: p.dailyBars || [], weeklyBars: p.weeklyBars || [], monthlyBars: p.monthlyBars || [],
          },
        });
      }
      const merge = { Prefer: 'resolution=merge-duplicates,return=minimal' };
      // Never let a trimmed copy from the browser replace fuller chart data already in the cloud.
      const barsSize = x => (x?.dailyBars?.length || 0) + (x?.weeklyBars?.length || 0) + (x?.monthlyBars?.length || 0);
      await Promise.all([...barMap.entries()].map(async ([k, row]) => {
        const have = await sb('GET', `pick_bars?select=bars&ticker=eq.${encodeURIComponent(row.ticker)}&starred_at=eq.${encodeURIComponent(row.starred_at)}&limit=1`);
        if (have.length && barsSize(have[0].bars) > barsSize(row.bars)) barMap.delete(k);
      }));
      if (barMap.size) await sb('POST', 'pick_bars?on_conflict=ticker,starred_at', [...barMap.values()], merge);
      if (pickRows.length) await sb('POST', 'picks?on_conflict=setup_id,ticker,starred_at', pickRows, merge);
      return send(200, { saved: pickRows.length });
    }

    // Old pages (still open in a tab) call this to delete every cloud pick they don't have,
    // which wiped picks starred on other devices. It now deletes nothing.
    if (route === '/api/picks/reconcile' && req.method === 'POST') {
      return send(200, { deleted: 0, skipped: 'retired' });
    }

    // Delete only the picks the user actually removed.
    if (route === '/api/picks/delete' && req.method === 'POST') {
      const { remove } = await readJsonBody(req);
      if (!Array.isArray(remove)) return send(400, { error: 'remove must be a list' });
      let deleted = 0;
      for (const k of remove) {
        if (!k || !k.ticker || !k.starredAt || k.setupId === undefined) continue;
        const match = `ticker=eq.${encodeURIComponent(k.ticker)}&starred_at=eq.${encodeURIComponent(iso(k.starredAt))}`;
        await sb('DELETE', `picks?setup_id=eq.${encodeURIComponent(String(k.setupId))}&${match}`);
        deleted++;
        // Drop the chart data only if no other setup still has this pick.
        const still = await sb('GET', `picks?select=id&${match}&limit=1`);
        if (!still.length) await sb('DELETE', `pick_bars?${match}`);
      }
      return send(200, { deleted });
    }

    // ---- Watchlist .txt files (sidebar slots 0-2 and the Watchlist Check slot) ----
    if (route === '/api/watchlists' && req.method === 'GET') {
      const rows = await sb('GET', 'watchlists?select=slot,name,tickers,raw_text,updated_at&order=slot.asc');
      return send(200, { watchlists: rows });
    }
    if (route === '/api/watchlists/save' && req.method === 'POST') {
      const { slot, name, tickers, rawText } = await readJsonBody(req);
      if (!['0', '1', '2', 'refine'].includes(String(slot)) || !name || !Array.isArray(tickers)) return send(400, { error: 'bad watchlist' });
      await sb('POST', 'watchlists?on_conflict=slot', [{
        slot: String(slot), name: String(name), tickers, raw_text: typeof rawText === 'string' ? rawText : null,
        updated_at: new Date().toISOString(),
      }], { Prefer: 'resolution=merge-duplicates,return=minimal' });
      return send(200, { saved: 1 });
    }
    if (route === '/api/watchlists/delete' && req.method === 'POST') {
      const { slot } = await readJsonBody(req);
      if (!['0', '1', '2', 'refine'].includes(String(slot))) return send(400, { error: 'bad slot' });
      await sb('DELETE', `watchlists?slot=eq.${encodeURIComponent(String(slot))}`);
      return send(200, { deleted: 1 });
    }

    // ---- New Highs tab: saved daily bars per ticker (shared across devices) ----
    if (route === '/api/nh-cache' && req.method === 'GET') {
      const rows = await sb('GET', 'nh_cache?select=ticker,bars,updated_at&limit=5000');
      const body = zlib.gzipSync(Buffer.from(JSON.stringify({ rows })));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      return res.end(body);
    }
    if (route === '/api/nh-cache/save' && req.method === 'POST') {
      const { rows } = await readJsonBody(req);
      if (!Array.isArray(rows)) return send(400, { error: 'bad rows' });
      const now = new Date().toISOString();
      const clean = rows.filter(r => r && typeof r.ticker === 'string' && Array.isArray(r.bars)).map(r => ({ ticker: r.ticker.slice(0, 20), bars: r.bars, updated_at: now }));
      if (clean.length) await sb('POST', 'nh_cache?on_conflict=ticker', clean, { Prefer: 'resolution=merge-duplicates,return=minimal' });
      return send(200, { saved: clean.length });
    }

    return send(404, { error: 'Unknown picks route' });
  } catch (e) {
    console.error(`[picks api] ${route}: ${e.message}`);
    return send(502, { error: e.message });
  }
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://localhost:${PORT}`);

  res.setHeader('Access-Control-Allow-Origin', '*');

  // Batch endpoint: one request → parallel server-side fetches → one response
  if (reqUrl.pathname === '/api/yf-batch') {
    const tickersParam = reqUrl.searchParams.get('tickers');
    const range        = reqUrl.searchParams.get('range')    || '1y';
    const interval     = reqUrl.searchParams.get('interval') || '1d';

    if (!tickersParam) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Missing tickers parameter' }));
    }

    const tickers = tickersParam.split(',').map(s => s.trim()).filter(Boolean);
    const settled = await Promise.allSettled(
      tickers.map(t => proxyYahoo(t, range, interval))
    );

    const out = {};
    for (let i = 0; i < tickers.length; i++) {
      const r = settled[i];
      if (r.status === 'fulfilled' && r.value.status === 200) {
        const parsed = parseYFBars(r.value.body);
        if (parsed) out[tickers[i]] = parsed;
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(out));
  }

  if (reqUrl.pathname === '/api/yf') {
    const ticker   = reqUrl.searchParams.get('ticker');
    const range    = reqUrl.searchParams.get('range')    || '1y';
    const interval = reqUrl.searchParams.get('interval') || '1d';

    if (!ticker) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Missing ticker parameter' }));
    }

    try {
      const { status, body } = await proxyYahoo(ticker, range, interval);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(body);
    } catch (e) {
      console.error(`[proxy] ${ticker}: ${e.message}`);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (reqUrl.pathname === '/api/yf-quote') {
    const tickersParam = reqUrl.searchParams.get('tickers');
    if (!tickersParam) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Missing tickers parameter' }));
    }

    await ensureCrumb();

    function fetchSector(ticker) {
      return new Promise((resolve) => {
        const qs = new URLSearchParams({ q: ticker, quotesCount: '1', newsCount: '0' });
        if (_yfCrumb) qs.set('crumb', _yfCrumb);
        const opts = {
          hostname: 'query1.finance.yahoo.com',
          path:     `/v1/finance/search?${qs}`,
          headers:  yfHeaders(),
        };
        const req = https.get(opts, (r) => {
          let b = '';
          r.on('data', chunk => { b += chunk; });
          r.on('end', () => {
            try {
              const d = JSON.parse(b);
              const quote = (d?.quotes || []).find(q => q.symbol === ticker);
              resolve({ ticker, sector: quote?.sector || null });
            } catch { resolve({ ticker, sector: null }); }
          });
        });
        req.on('error', () => resolve({ ticker, sector: null }));
        req.setTimeout(8000, () => { req.destroy(); resolve({ ticker, sector: null }); });
      });
    }

    // Fetch all tickers in parallel (max 10 concurrent)
    const symbols   = tickersParam.split(',').map(s => s.trim()).filter(Boolean);
    const CONC      = 10;
    const sectorMap = {};
    for (let i = 0; i < symbols.length; i += CONC) {
      const batch   = symbols.slice(i, i + CONC);
      const results = await Promise.all(batch.map(fetchSector));
      results.forEach(({ ticker, sector }) => { if (sector) sectorMap[ticker] = sector; });
      if (i + CONC < symbols.length) await new Promise(r => setTimeout(r, 150));
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(sectorMap));
    return;
  }

  if (reqUrl.pathname === '/api/yf-earnings') {
    const tickersParam = reqUrl.searchParams.get('tickers');
    if (!tickersParam) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Missing tickers parameter' }));
    }

    await ensureCrumb();

    function fetchEarningsTimestamps(symbols) {
      return new Promise((resolve) => {
        const qs = new URLSearchParams({
          symbols:   symbols.join(','),
          fields:    'earningsTimestamp,earningsTimestampStart,earningsTimestampEnd',
          formatted: 'false',
        });
        if (_yfCrumb) qs.set('crumb', _yfCrumb);
        const opts = {
          hostname: 'query1.finance.yahoo.com',
          path:     `/v7/finance/quote?${qs}`,
          headers:  yfHeaders(),
        };
        const req = https.get(opts, (r) => {
          let b = '';
          r.on('data', chunk => { b += chunk; });
          r.on('end', () => {
            try {
              const d    = JSON.parse(b);
              const list = d?.quoteResponse?.result || [];
              const map  = {};
              list.forEach(q => {
                // Use earningsTimestampStart (earliest edge of the estimate window)
                const ts = q.earningsTimestampStart || q.earningsTimestamp;
                if (ts) map[q.symbol] = ts; // Unix seconds
              });
              resolve(map);
            } catch { resolve({}); }
          });
        });
        req.on('error', () => resolve({}));
        req.setTimeout(10000, () => { req.destroy(); resolve({}); });
      });
    }

    const symbols     = tickersParam.split(',').map(s => s.trim()).filter(Boolean);
    const BATCH       = 100;
    const earningsMap = {};
    for (let i = 0; i < symbols.length; i += BATCH) {
      const batch  = symbols.slice(i, i + BATCH);
      const result = await fetchEarningsTimestamps(batch);
      Object.assign(earningsMap, result);
      if (i + BATCH < symbols.length) await new Promise(r => setTimeout(r, 200));
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(earningsMap));
    return;
  }

  if (reqUrl.pathname === '/api/yf-fundamentals') {
    const ticker = (reqUrl.searchParams.get('ticker') || '').trim().toUpperCase();
    if (!ticker) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Missing ticker parameter' }));
    }

    await ensureCrumb();
    const data = await fetchOneFundamentals(ticker);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
    return;
  }

  // Bulk fundamentals for the Watchlist Check tab — one request for a whole
  // watchlist instead of one per ticker. Fans out server-side at a modest
  // concurrency (quoteSummary is a heavier call than the /v7/finance/quote
  // batching used by /api/yf-earnings above, so this stays lower: 6 at a time).
  if (reqUrl.pathname === '/api/yf-fundamentals-bulk') {
    const tickersParam = reqUrl.searchParams.get('tickers');
    if (!tickersParam) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Missing tickers parameter' }));
    }

    await ensureCrumb();

    const symbols = [...new Set(tickersParam.split(',').map(s => s.trim().toUpperCase()).filter(Boolean))];
    const CONC    = 10;
    const fundMap = {};
    for (let i = 0; i < symbols.length; i += CONC) {
      const batch   = symbols.slice(i, i + CONC);
      // Cache-hit tickers resolve instantly (no Yahoo round trip), so only pause
      // between batches that actually did network work — cuts wait time on
      // repeat/partial-cache loads without hammering Yahoo on a fully-cold list.
      const hadMiss = batch.some(t => {
        const c = _fundamentalsCache.get(t);
        return !(c && Date.now() - c.ts < FUNDAMENTALS_CACHE_TTL);
      });
      const results = await Promise.all(batch.map(t => fetchOneFundamentals(t)));
      batch.forEach((t, idx) => { fundMap[t] = results[idx]; });
      if (hadMiss && i + CONC < symbols.length) await new Promise(r => setTimeout(r, 80));
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(fundMap));
    return;
  }

  // ── Stooq proxy (used for Philippine / PSE stock data) ──────────────────────
  if (reqUrl.pathname === '/api/stooq') {
    const symbol   = reqUrl.searchParams.get('symbol')   || '';
    const interval = reqUrl.searchParams.get('interval') || 'd';
    const d1       = reqUrl.searchParams.get('d1')       || '';
    const d2       = reqUrl.searchParams.get('d2')       || '';

    if (!symbol) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Missing symbol' }));
    }

    try {
      const qs = new URLSearchParams({ s: symbol, i: interval });
      if (d1) qs.set('d1', d1);
      if (d2) qs.set('d2', d2);

      const raw = await new Promise((resolve, reject) => {
        const opts = {
          hostname: 'stooq.com',
          path:     `/q/d/l/?${qs}`,
          headers:  { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        };
        const r = https.get(opts, (resp) => {
          let body = '';
          resp.on('data', c => { body += c; });
          resp.on('end',  () => resolve({ status: resp.statusCode, body }));
        });
        r.on('error', reject);
        r.setTimeout(14000, () => r.destroy(new Error('Stooq timeout')));
      });

      // Stooq returns CSV: Date,Open,High,Low,Close,Volume
      const lines = raw.body.trim().split('\n');
      const bars  = [];
      for (let i = 1; i < lines.length; i++) {
        const p = lines[i].split(',');
        if (p.length < 5) continue;
        const c = parseFloat(p[4]);
        if (!c || isNaN(c)) continue;
        bars.push({
          t: new Date(p[0]).getTime(),       // ms since epoch
          o: parseFloat(p[1]) || c,
          h: parseFloat(p[2]) || c,
          l: parseFloat(p[3]) || c,
          c,
          v: parseFloat(p[5]) || 0,
        });
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ bars }));
    } catch (e) {
      console.error(`[stooq] ${symbol}: ${e.message}`);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── Finviz Elite groups proxy (sector / industry 1-week performance) ─────────
  if (reqUrl.pathname === '/api/finviz-groups') {
    const type = (reqUrl.searchParams.get('type') || 'sector').replace(/[^a-z]/gi, '');
    if (type !== 'sector' && type !== 'industry') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'type must be sector or industry' }));
    }

    const FINVIZ_AUTH = 'f865b0bd-966b-4df5-a03b-f686ce527abf';
    const CACHE_TTL   = 15 * 60 * 1000;

    if (!server._finvizCache) server._finvizCache = new Map();
    const cached = server._finvizCache.get(type);
    if (cached && Date.now() - cached.ts < CACHE_TTL) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(cached.data));
    }

    function parseCSVLine(line) {
      const cells = [];
      let cur = '', inQ = false;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '"') { inQ = !inQ; }
        else if (line[i] === ',' && !inQ) { cells.push(cur.trim()); cur = ''; }
        else { cur += line[i]; }
      }
      cells.push(cur.trim());
      return cells;
    }

    function parseFinvizCSV(csv) {
      const lines = csv.trim().split(/\r?\n/).filter(Boolean);
      if (lines.length < 2) return null;
      const headers = parseCSVLine(lines[0]);
      const nameIdx = headers.findIndex(h => /^name$/i.test(h) || /^sector$/i.test(h) || /^industry$/i.test(h));
      const perfIdx = headers.findIndex(h =>
        /perf.*week/i.test(h) || /^performance$/i.test(h) || /perf\s*1w/i.test(h) ||
        /^1w$/i.test(h) || /^week$/i.test(h)
      );
      if (nameIdx < 0 || perfIdx < 0) {
        return { error: `Columns not found. Headers: ${headers.join(', ')}` };
      }
      const results = [];
      for (let i = 1; i < lines.length; i++) {
        const cells = parseCSVLine(lines[i]);
        if (cells.length <= Math.max(nameIdx, perfIdx)) continue;
        const name = cells[nameIdx];
        const val  = parseFloat(cells[perfIdx].replace('%', '').replace('+', ''));
        if (!name || isNaN(val)) continue;
        results.push({ name, perf1w: val });
      }
      return results.length > 0 ? results : { error: 'No rows parsed from CSV' };
    }

    try {
      // v=140 = performance view with "Performance (Week)" column; auth= token, no cookies needed
      const path = `/grp_export?g=${type}&v=140&auth=${FINVIZ_AUTH}`;
      const raw  = await rawHttpsGet({ hostname: 'elite.finviz.com', path, headers: {} });

      console.log(`[finviz] ${type} status=${raw.status} preview: ${raw.body.substring(0, 200)}`);

      if (raw.status !== 200) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `Finviz returned HTTP ${raw.status}`, preview: raw.body.substring(0, 200) }));
      }

      const data = parseFinvizCSV(raw.body);
      if (!data || data.error) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: (data && data.error) || 'Failed to parse CSV', preview: raw.body.substring(0, 200) }));
      }

      if (type === 'industry') data.sort((a, b) => b.perf1w - a.perf1w);

      server._finvizCache.set(type, { ts: Date.now(), data });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      console.error(`[finviz] ${type}: ${e.message}`);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── Finviz Elite industry constituents (tickers for the industry glance) ────
  if (reqUrl.pathname === '/api/finviz-industry-tickers') {
    const industry = (reqUrl.searchParams.get('industry') || '').trim();
    if (!industry) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'industry is required' }));
    }

    const FINVIZ_AUTH = 'f865b0bd-966b-4df5-a03b-f686ce527abf';
    const CACHE_TTL   = 15 * 60 * 1000;

    if (!server._finvizIndustryCache) server._finvizIndustryCache = new Map();
    const cached = server._finvizIndustryCache.get(industry);
    if (cached && Date.now() - cached.ts < CACHE_TTL) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(cached.data));
    }

    function parseCSVLine(line) {
      const cells = [];
      let cur = '', inQ = false;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '"') { inQ = !inQ; }
        else if (line[i] === ',' && !inQ) { cells.push(cur.trim()); cur = ''; }
        else { cur += line[i]; }
      }
      cells.push(cur.trim());
      return cells;
    }

    function parseFinvizScreenerCSV(csv, expectedIndustry) {
      const lines = csv.trim().split(/\r?\n/).filter(Boolean);
      if (lines.length < 2) return null;
      const headers    = parseCSVLine(lines[0]);
      const tickerIdx  = headers.findIndex(h => /^ticker$/i.test(h));
      const capIdx     = headers.findIndex(h => /^market cap$/i.test(h));
      const industryIdx = headers.findIndex(h => /^industry$/i.test(h));
      if (tickerIdx < 0) return { error: `Ticker column not found. Headers: ${headers.join(', ')}` };
      const expected = expectedIndustry.toLowerCase();
      const rows = [];
      for (let i = 1; i < lines.length; i++) {
        const cells = parseCSVLine(lines[i]);
        if (cells.length <= tickerIdx) continue;
        const ticker = cells[tickerIdx];
        const cap    = capIdx >= 0 ? parseFloat(cells[capIdx]) : 0;
        if (!ticker) continue;
        // Finviz silently ignores an unrecognized industry filter and returns the
        // whole market instead of erroring, so cross-check the Industry column
        // to make sure the filter actually applied before trusting the results.
        if (industryIdx >= 0 && cells[industryIdx].toLowerCase() !== expected) continue;
        rows.push({ ticker, cap: isNaN(cap) ? 0 : cap });
      }
      return rows.length > 0 ? rows : { error: 'No matching rows — industry filter may not have applied' };
    }

    try {
      const slug = industry.toLowerCase().replace(/[^a-z0-9]/g, '');
      const path = `/export?v=111&f=ind_${slug}&auth=${FINVIZ_AUTH}`;
      const raw  = await rawHttpsGet({ hostname: 'elite.finviz.com', path, headers: {} });

      if (raw.status !== 200) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `Finviz returned HTTP ${raw.status}`, preview: raw.body.substring(0, 200) }));
      }

      const rows = parseFinvizScreenerCSV(raw.body, industry);
      if (!rows || rows.error) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: (rows && rows.error) || 'Failed to parse CSV', preview: raw.body.substring(0, 200) }));
      }

      rows.sort((a, b) => b.cap - a.cap);
      const data = { tickers: rows.slice(0, 14).map(r => r.ticker) };

      server._finvizIndustryCache.set(industry, { ts: Date.now(), data });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      console.error(`[finviz-industry] ${industry}: ${e.message}`);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── Finviz Elite ticker → sector lookup (batch, arbitrary ticker list) ──────
  // Used by the Watchlist Check "Refine" sector pie so it groups by the same
  // sector taxonomy/names the Tweekly tab shows, instead of Yahoo's.
  if (reqUrl.pathname === '/api/finviz-ticker-sectors') {
    const tickersParam = reqUrl.searchParams.get('tickers');
    if (!tickersParam) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'tickers is required' }));
    }

    const FINVIZ_AUTH = 'f865b0bd-966b-4df5-a03b-f686ce527abf';

    function parseCSVLine(line) {
      const cells = [];
      let cur = '', inQ = false;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '"') { inQ = !inQ; }
        else if (line[i] === ',' && !inQ) { cells.push(cur.trim()); cur = ''; }
        else { cur += line[i]; }
      }
      cells.push(cur.trim());
      return cells;
    }

    // Parses a v=111 screener export and returns { TICKER: { sector, industry } } —
    // both columns sit right next to each other in the same CSV row, so this is
    // one call for the Refine sector pie AND the sector/industry table.
    function parseTickerSectorCSV(csv) {
      const lines = csv.trim().split(/\r?\n/).filter(Boolean);
      if (lines.length < 2) return {};
      const headers    = parseCSVLine(lines[0]);
      const tickerIdx  = headers.findIndex(h => /^ticker$/i.test(h));
      const sectorIdx  = headers.findIndex(h => /^sector$/i.test(h));
      const industryIdx = headers.findIndex(h => /^industry$/i.test(h));
      if (tickerIdx < 0 || sectorIdx < 0) return {};
      const out = {};
      for (let i = 1; i < lines.length; i++) {
        const cells = parseCSVLine(lines[i]);
        if (cells.length <= Math.max(tickerIdx, sectorIdx, industryIdx)) continue;
        const ticker   = cells[tickerIdx];
        const sector   = cells[sectorIdx];
        const industry = industryIdx >= 0 ? cells[industryIdx] : null;
        if (ticker && sector) out[ticker] = { sector, industry: industry || null };
      }
      return out;
    }

    const symbols = tickersParam.split(',').map(s => s.trim()).filter(Boolean);
    const BATCH   = 75; // comfortably under any URL-length concern; tested 50 in one call live
    const sectorMap = {};

    try {
      for (let i = 0; i < symbols.length; i += BATCH) {
        const batch = symbols.slice(i, i + BATCH);
        const path  = `/export?v=111&t=${encodeURIComponent(batch.join(','))}&auth=${FINVIZ_AUTH}`;
        const raw   = await rawHttpsGet({ hostname: 'elite.finviz.com', path, headers: {} });
        if (raw.status === 200) Object.assign(sectorMap, parseTickerSectorCSV(raw.body));
        if (i + BATCH < symbols.length) await new Promise(r => setTimeout(r, 150));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(sectorMap));
    } catch (e) {
      console.error(`[finviz-ticker-sectors] ${e.message}`);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── Finviz per-ticker quote page: company description + recent news ──────
  // (used by Refine's ticker-detail popup). Finviz's own domain, not the
  // elite.finviz.com host used elsewhere, since elite.finviz.com/quote.ashx
  // 301-redirects (3 hops) to finviz.com/stock?t=X&auth=TOKEN -- the auth
  // token unlocks the elite page there directly, so we call that URL straight.
  if (reqUrl.pathname === '/api/finviz-quote') {
    const ticker = (reqUrl.searchParams.get('ticker') || '').trim().toUpperCase();
    if (!ticker) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'ticker is required' }));
    }

    const FINVIZ_AUTH = 'f865b0bd-966b-4df5-a03b-f686ce527abf';

    // Some headlines carry a small colored badge showing the day's price
    // change for the story's own ticker (Finviz's way of flagging news tied
    // to a significant move) -- e.g. <span class="fv-label ... is-negative-200">
    // -5.25%</span>. Most headlines have no badge at all.
    function parseFinvizQuotePage(html) {
      const descMatch = html.match(/<div class="quote_profile-bio">([\s\S]*?)<\/div>/);
      const description = descMatch ? descMatch[1].replace(/\s+/g, ' ').trim() : null;

      const rowRe = /<tr class="cursor-pointer has-label" onclick="trackAndOpenNews\(event, '[^']*', '([^']*)'\);">([\s\S]*?)<\/tr>/g;
      const news = [];
      let m;
      while ((m = rowRe.exec(html)) && news.length < 30) {
        const [, url, body] = m;
        const timeMatch  = body.match(/<td[^>]*align="right"[^>]*>\s*([\s\S]*?)\s*<\/td>/);
        const headMatch  = body.match(/<a class="tab-link-news"[^>]*>\s*([\s\S]*?)\s*<\/a>/);
        const srcMatch   = body.match(/<span>\(([^)]*)\)<\/span>/);
        const priceMatch = body.match(/<span class="fv-label[^"]*(is-positive|is-negative)[^"]*"[^>]*>\s*([+-]?[\d.,]+%)\s*<\/span>/);
        if (!headMatch) continue;
        // Most rows carry a full https:// link, but Finviz's own newswire
        // items (e.g. source "InvestorsHub") sometimes only give a path
        // like "/news/392219/..." -- relative to finviz.com, not to us, so
        // left as-is it opens on our own site as a 404 instead.
        const fullUrl = url.startsWith('/') ? `https://finviz.com${url}` : url;
        news.push({
          time:        timeMatch ? timeMatch[1].replace(/\s+/g, ' ').trim() : null,
          headline:    headMatch[1].replace(/\s+/g, ' ').trim(),
          url:         fullUrl,
          source:      srcMatch ? srcMatch[1].trim() : null,
          priceChange: priceMatch ? priceMatch[2].trim() : null,
          positive:    priceMatch ? priceMatch[1] === 'is-positive' : null,
        });
      }
      // Finviz's own AI-generated "why is this moving" blurb, when it has one
      // for this ticker today -- embedded as a JSON blob right in the page.
      let whyMoving = null;
      const whyMatch = html.match(/<script id="why-stock-moving-init-data-0" type="application\/json">([\s\S]*?)<\/script>/);
      if (whyMatch) {
        try {
          const parsed = JSON.parse(whyMatch[1]);
          if (parsed && parsed.whyMoving) {
            const w = parsed.whyMoving;
            whyMoving = {
              headline: w.headline || null,
              dateTime: w.dateTime || null,
              summary:  w.summary  || null,
              sentiment: w.sentiment || null,
              catalyst: !!w.catalyst,
            };
          }
        } catch (e) { /* malformed/absent -- leave whyMoving as null */ }
      }

      return { description, news, whyMoving };
    }

    try {
      const raw = await rawHttpsGet({
        hostname: 'finviz.com',
        path: `/stock?t=${encodeURIComponent(ticker)}&auth=${FINVIZ_AUTH}`,
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });
      if (raw.status !== 200) throw new Error(`status ${raw.status}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(parseFinvizQuotePage(raw.body)));
    } catch (e) {
      console.error(`[finviz-quote] ${ticker}: ${e.message}`);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── PSE bars: historical OHLCV from pse_history (daily / weekly / monthly) ───
  if (reqUrl.pathname === '/api/pse/bars') {
    const symbol   = (reqUrl.searchParams.get('symbol') || '').toUpperCase();
    const interval = reqUrl.searchParams.get('interval') || 'd'; // d | w | m

    const stock = symbol && pseHistory.stocks[symbol];
    if (!stock) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: `No PSE history for ${symbol}` }));
    }

    const sortedDates = Object.keys(stock.days).sort();
    // Days are stored as compact arrays: [open, high, low, close, volume, value, netForeign]
    const dailyBars = sortedDates
      .map(ds => {
        const d = stock.days[ds];
        const close = Array.isArray(d) ? d[3] : d.close;
        if (close == null) return null;
        return {
          t: new Date(ds + 'T00:00:00+08:00').getTime(),
          o: Array.isArray(d) ? d[0] : d.open,
          h: Array.isArray(d) ? d[1] : d.high,
          l: Array.isArray(d) ? d[2] : d.low,
          c: close,
          v: (Array.isArray(d) ? d[4] : d.volume) || 0,
        };
      })
      .filter(Boolean);

    if (interval === 'd') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ bars: dailyBars }));
    }

    // Aggregate to weekly (Monday-keyed) or monthly (YYYY-MM keyed).
    // `t` is a Philippine-midnight instant (see `ds + 'T00:00:00+08:00'` above), but this
    // server may run in a different timezone (e.g. UTC) — reading it back with plain
    // getDay()/toISOString() recovers the server's calendar date, which for any UTC-offset
    // host is the PREVIOUS Philippine day (UTC midnight Manila is still the evening before in
    // UTC). That pushed the first trading day of a week/month into the prior bucket. Shifting
    // the instant forward by the PH UTC offset before reading it back fixes this regardless of
    // what timezone the server itself runs in.
    const PH_OFFSET_MS = 8 * 60 * 60 * 1000;
    const getKey = interval === 'w'
      ? (t) => { const d = new Date(t + PH_OFFSET_MS); const day = d.getUTCDay() || 7; d.setUTCDate(d.getUTCDate() - day + 1); return d.toISOString().slice(0, 10); }
      : (t) => new Date(t + PH_OFFSET_MS).toISOString().slice(0, 7);

    const grouped = new Map();
    for (const bar of dailyBars) {
      const k = getKey(bar.t);
      if (!grouped.has(k)) grouped.set(k, []);
      grouped.get(k).push(bar);
    }
    const aggBars = [...grouped.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([, bars]) => ({
        t: bars[0].t,
        o: bars[0].o,
        h: Math.max(...bars.map(b => b.h)),
        l: Math.min(...bars.map(b => b.l)),
        c: bars[bars.length - 1].c,
        v: bars.reduce((s, b) => s + b.v, 0),
      }));

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ bars: aggBars }));
  }

  // ── PSE market performance: 1D/1W/1M/3M/YTD/1Y returns + turnover for every stock ──
  if (reqUrl.pathname === '/api/pse/market-performance') {
    const dates = pseHistory.dates.slice().sort();
    const latestDate = dates[dates.length - 1];
    if (!latestDate) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ date: null, totalValue: 0, totalVolume: 0, stocks: [] }));
    }

    const yearStart = latestDate.slice(0, 4) + '-01-01';
    const pctReturn = (bars, n) => {
      if (bars.length < 2) return null;
      const idx = Math.max(0, bars.length - 1 - n);
      const past = bars[idx].c;
      if (!past) return null;
      return (bars[bars.length - 1].c / past - 1) * 100;
    };
    const ytdReturn = (bars) => {
      if (bars.length < 2) return null;
      const ytdBar = bars.find(b => b.d >= yearStart);
      if (!ytdBar || !ytdBar.c) return null;
      return (bars[bars.length - 1].c / ytdBar.c - 1) * 100;
    };

    let totalValue = 0, totalVolume = 0;
    const stocks = [];

    for (const symbol of Object.keys(pseHistory.stocks)) {
      const stock = pseHistory.stocks[symbol];
      const sortedDates = Object.keys(stock.days).sort();
      const bars = sortedDates
        .map(d => {
          const day = stock.days[d];
          const close = Array.isArray(day) ? day[3] : day.close;
          return close == null ? null : { d, c: close };
        })
        .filter(Boolean);
      if (bars.length < 2) continue;

      const todayDay = stock.days[latestDate];
      if (!todayDay) continue; // didn't trade on the latest report date

      const volume = Array.isArray(todayDay) ? todayDay[4] : todayDay.volume;
      const value  = Array.isArray(todayDay) ? todayDay[5] : todayDay.value;

      if (value != null)  totalValue  += value;
      if (volume != null) totalVolume += volume;

      stocks.push({
        symbol,
        name:   stock.name,
        close:  bars[bars.length - 1].c,
        d1:     pctReturn(bars, 1),
        w1:     pctReturn(bars, 5),
        m1:     pctReturn(bars, 21),
        m3:     pctReturn(bars, 63),
        ytd:    ytdReturn(bars),
        y1:     pctReturn(bars, 252),
        volume: volume ?? null,
        value:  value  ?? null,
      });
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ date: latestDate, totalValue, totalVolume, stocks }));
  }

  // ── PSE history: start build ─────────────────────────────────────────────────
  if (reqUrl.pathname === '/api/pse/build-history' && req.method === 'POST') {
    if (!pseBuild.running) runPSEHistoryBuild().catch(e => console.error('[PSE build]', e.message));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ started: true }));
  }

  // ── PSE history: status ───────────────────────────────────────────────────────
  if (reqUrl.pathname === '/api/pse/history-status') {
    const dates   = pseHistory.dates.sort();
    const oldest  = dates[0]       || null;
    const newest  = dates[dates.length - 1] || null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      cached:  dates.length,
      oldest,
      newest,
      running: pseBuild.running,
      total:   pseBuild.total,
      done:    pseBuild.done,
      failed:  pseBuild.failed,
      latest:  pseBuild.latest,
    }));
  }

  // ── PSE EOD weekly scan ──────────────────────────────────────────────────────
  if (reqUrl.pathname === '/api/pse/week') {
    try {
      const days    = pseWeekDays();
      const settled = await Promise.allSettled(days.map(fetchPSEDay));
      const weekData = {};  // date -> stocks[]
      days.forEach((d, i) => {
        const r = settled[i];
        if (r.status !== 'fulfilled' || !r.value) return;
        const { stocks } = r.value;
        if (stocks && stocks.length > 0) weekData[d] = stocks;
      });

      const dates = Object.keys(weekData).sort();
      if (dates.length === 0) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'No PSE data available for this week yet' }));
      }

      const latestDate = dates[dates.length - 1];
      const stockMap   = {};

      for (const [dateStr, stocks] of Object.entries(weekData)) {
        for (const s of stocks) {
          if (!stockMap[s.symbol])
            stockMap[s.symbol] = { symbol: s.symbol, name: s.name, days: {} };
          stockMap[s.symbol].days[dateStr] = {
            open: s.open, high: s.high, low: s.low, close: s.close,
            volume: s.volume, value: s.value, netForeign: s.netForeign,
          };
        }
      }

      const output = [];
      for (const data of Object.values(stockMap)) {
        const dayEntries = Object.entries(data.days).sort(([a], [b]) => a.localeCompare(b));
        const latest = data.days[latestDate];
        if (!latest || latest.close == null) continue;

        const highs   = dayEntries.map(([, d]) => d.high).filter(v => v != null);
        const lows    = dayEntries.map(([, d]) => d.low).filter(v => v != null);
        const weekHigh = highs.length ? Math.max(...highs) : latest.high;
        const weekLow  = lows.length  ? Math.min(...lows)  : latest.low;
        const range    = (weekHigh != null && weekLow != null) ? weekHigh - weekLow : 0;
        const rangePos = range > 0 ? Math.round((latest.close - weekLow) / range * 100) : 50;

        // Current-week days before today
        const weekPrevVols = dayEntries
          .filter(([d]) => d !== latestDate)
          .map(([, d]) => d.volume)
          .filter(v => v != null && v > 0);

        // History days before the current display window (for Monday and to always reach 5)
        const windowStart  = dates[0];
        const histSymData  = pseHistory.stocks[data.symbol];
        const histPrevVols = histSymData
          ? Object.entries(histSymData.days)
              .filter(([d]) => d < windowStart)
              .sort(([a], [b]) => b.localeCompare(a))  // newest first
              .slice(0, 5)
              .map(([, compact]) => compact[4])         // index 4 = volume
              .filter(v => v != null && v > 0)
          : [];

        // Take up to 5 days total (most recent first: current week + history)
        const prevVols    = [...weekPrevVols, ...histPrevVols].slice(0, 5);
        const avgPrevVol  = prevVols.length ? Math.round(prevVols.reduce((a, b) => a + b, 0) / prevVols.length) : null;
        const volumeRatio = avgPrevVol && latest.volume ? Math.round(latest.volume / avgPrevVol * 10) / 10 : null;

        const weekValue   = dayEntries
          .map(([, d]) => d.value)
          .filter(v => v != null && v > 0)
          .reduce((a, b) => a + b, 0) || null;

        const firstDay = dayEntries[0] ? dayEntries[0][1] : null;
        output.push({
          symbol: data.symbol, name: data.name, latestDate,
          close: latest.close, open: latest.open,
          high: latest.high, low: latest.low,
          weekHigh, weekLow, rangePos,
          volume: latest.volume, avgPrevVol, volumeRatio,
          latestValue: latest.value || null,
          weekValue,
          netForeign: latest.netForeign,
          daysAvailable: dayEntries.length,
          weekFirstOpen: firstDay ? firstDay.open : null,
        });
      }

      output.sort((a, b) => b.rangePos - a.rangePos);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ dates, latestDate, stocks: output }));
    } catch (e) {
      console.error(`[PSE] ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: e.message }));
    }
  }

  // ── PSE PSEi/sector indices: today's live values straight from pse.com.ph ────
  // The client stores a rolling 5-day window of these snapshots in localStorage
  // and computes % change itself — no PDF parsing, no server-side history needed.
  if (reqUrl.pathname === '/api/pse/sectors') {
    try {
      const sectors = await fetchPSEFramesSectors();
      if (!sectors || Object.keys(sectors).length === 0) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'PSE index data unavailable right now' }));
      }
      // Philippine Stock Exchange trades on Manila time (UTC+8, no DST)
      const date = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ date, sectors }));
    } catch (e) {
      console.error(`[PSE sectors] ${e.message}`);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: e.message }));
    }
  }

  // ── Market report (Golden Hotpot HQ): daily US Macro/Company news for the Timeline hover panel
  if (reqUrl.pathname === '/api/market-report') {
    const date = reqUrl.searchParams.get('date') || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'date must be YYYY-MM-DD' }));
    }
    try {
      const data = await fetchMarketReport(date);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(data));
    } catch (e) {
      console.error(`[market-report] ${date}: ${e.message}`);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: e.message }));
    }
  }

  // ── US sizing ⇄ "US Calc" gsheet (Apps Script web app). The web-app token stays on the server.
  // Needs env: SHEET_WEBAPP_URL, SHEET_WEBAPP_TOKEN, US_SIZING_PUSH_KEY (shared secret the page sends).
  if (reqUrl.pathname === '/api/us-sizing/sheet' || reqUrl.pathname === '/api/us-sizing/push') {
    return handleUsSizingApi(req, res, reqUrl);
  }

  // ── My Picks cloud backup (Supabase). The browser talks only to these routes;
  // the Supabase secret key stays here on the server.
  if (reqUrl.pathname.startsWith('/api/picks') || reqUrl.pathname.startsWith('/api/watchlists') || reqUrl.pathname.startsWith('/api/nh-cache')) {
    return handlePicksApi(req, res, reqUrl);
  }

  // Phone version: the same page, opened at /mobile, with "Add to Home Screen" name + icon.
  if (reqUrl.pathname === '/mobile' || reqUrl.pathname === '/mobile/') {
    return fs.readFile(path.join(__dirname, 'screener.html'), 'utf8', (err, html) => {
      if (err) { res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('Error'); }
      const tags = '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">\n' +
        '<meta name="apple-mobile-web-app-capable" content="yes">\n<meta name="mobile-web-app-capable" content="yes">\n' +
        '<meta name="apple-mobile-web-app-status-bar-style" content="default">\n<meta name="apple-mobile-web-app-title" content="Stock Screener">\n' +
        '<meta name="theme-color" content="#ffffff">\n<link rel="apple-touch-icon" href="/mobile-icon.png">';
      html = html.replace('<meta name="viewport" content="width=device-width, initial-scale=1.0">', tags)
                 .replace('<title>Stock Market Screener © Neil Tee</title>', '<title>Stock Screener</title>');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(html);
    });
  }

  // Static file server
  let filePath = reqUrl.pathname === '/' ? '/screener.html' : reqUrl.pathname;
  const fullPath = path.join(__dirname, filePath);
  const ext = path.extname(fullPath).toLowerCase();

  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    } else {
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'text/plain' });
      res.end(content);
    }
  });
});

// Load PSE history from disk, then fill in any missing recent days in the background
loadPSEHistory();
runPSEHistoryBuild().catch(() => {});
// PSE publishes the EOD report a few hours after the 3:30pm PH close, at an
// inconsistent time — so poll periodically to pick up today's data as soon as
// it's posted, instead of waiting for the next server restart. Cheap when
// already up to date: runPSEHistoryBuild() no-ops if there's nothing missing.
setInterval(() => runPSEHistoryBuild().catch(() => {}), 15 * 60 * 1000);

// Fetch crumb at startup so the first scan request doesn't have to wait for it
refreshYFCrumb().catch(() => {});
// Refresh every 24 minutes to stay within the 25-min TTL
setInterval(() => refreshYFCrumb().catch(() => {}), 24 * 60 * 1000);

// Keep the free Supabase project from pausing: one tiny read every 12 hours.
if (sbReady()) {
  const pingSupabase = () => sb('GET', 'picks?select=id&limit=1')
    .then(() => console.log('[supabase] keep-alive ok'))
    .catch(e => console.error(`[supabase] keep-alive failed: ${e.message}`));
  pingSupabase();
  setInterval(pingSupabase, 12 * 60 * 60 * 1000);
}

server.listen(PORT, () => {
  console.log(`CTS Screener running → http://localhost:${PORT}/screener.html`);
  console.log(`Yahoo Finance proxy  → http://localhost:${PORT}/api/yf?ticker=AAPL&range=1y&interval=1d`);
});
