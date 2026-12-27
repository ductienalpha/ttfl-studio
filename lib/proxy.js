// lib/proxy.js — lõi proxy (Node runtime, không dependency)
// Một serverless function duy nhất: api/proxy.js re-export file này; vercel.json rewrite mọi
// /api/<route> -> /api/proxy?__path=/api/<route> (Hobby giới hạn 12 function/deployment).
// Proxy /api/* sang backend gốc ttfl Studio. Phía server làm hộ trình duyệt:
//   1) Handshake bot (PoW FNV-1a) lấy cookie phiên ttfl_session.
//   2) Đăng nhập tài khoản dùng chung (env TTFL_USER/TTFL_PASS), fallback acc ẩn danh.
//   3) Khi thiếu lượt buff: /api/gate/start -> short link YeuMoney -> load_nv_nhanh lấy
//      link đích /?gate=<token> -> GET /?gate=<token> -> /api/gate/verify.
// Client không cần login, không cần vượt link.
'use strict';

// Backend self-host mặc định (ttfl-selfhost: API + SQLite + runner Chromium).
// Nguồn origin theo thứ tự: env TTFL_ORIGIN -> origin động do GitHub Actions ghi
// (ttfl-state/origin.json, tunnel cloudflared của job 6h) -> tunnel local dự phòng.
// pickOrigin() thăm dò /healthz và bỏ qua origin chết.
// State branch: keepalive commits here instead of main so Vercel does not deploy on every snapshot.
const STATE_REF = 'ttfl-state';
const GHA_ORIGIN_FILE = 'https://raw.githubusercontent.com/ductienalpha/ttfl-studio/' + STATE_REF + '/ttfl-state/origin.json';
const GHA_ORIGINS_FILE = 'https://raw.githubusercontent.com/ductienalpha/ttfl-studio/' + STATE_REF + '/ttfl-state/origins.json';
const MACHINE_FILE = 'https://raw.githubusercontent.com/ductienalpha/ttfl-studio/' + STATE_REF + '/ttfl-state/machine.json';
let machineUrl = '';
let machineCheckedAt = 0;
const FALLBACK_ORIGIN = 'https://savings-playing-affecting-tissue.trycloudflare.com';
const DEAD_ORIGINS = new Set([]);
let dynamicOrigin = '';
let dynamicOrigins = [];
let dynamicCheckedAt = 0;
let ORIGIN = (process.env.TTFL_ORIGIN || FALLBACK_ORIGIN).replace(/\/+$/, '');
function cleanOrigin(u) {
  const s = String(u || '').trim().replace(/\/+$/, '');
  return s && /^https?:\/\//.test(s) && !DEAD_ORIGINS.has(s) ? s : '';
}
async function readDynamicOrigin() {
  if (Date.now() - dynamicCheckedAt < 30000) return dynamicOrigin;
  dynamicCheckedAt = Date.now();
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    const r = await fetch(GHA_ORIGIN_FILE + '?t=' + Date.now(), { signal: ctrl.signal, cache: 'no-store' });
    clearTimeout(timer);
    if (r.ok) {
      const j = await r.json();
      const u = cleanOrigin(j && j.url);
      if (u) dynamicOrigin = u;
    }
  } catch { /* giữ origin cũ */ }
  // Origin pool ("câu trộm" mode): any healthy public TTFL instance listed in
  // ttfl-state/origins.json ({ "urls": [...] }) can serve as backend fallback.
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    const r = await fetch(GHA_ORIGINS_FILE + '?t=' + Date.now(), { signal: ctrl.signal, cache: 'no-store' });
    clearTimeout(timer);
    if (r.ok) {
      const j = await r.json();
      const list = Array.isArray(j) ? j : (j && Array.isArray(j.urls) ? j.urls : []);
      const cleaned = list.map(cleanOrigin).filter(Boolean);
      if (cleaned.length) dynamicOrigins = cleaned;
    }
  } catch { /* pool optional */ }
  return dynamicOrigin;
}
async function isTtflOrigin(u) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    const r = await fetch(u + '/healthz', { signal: ctrl.signal, cache: 'no-store' });
    clearTimeout(timer);
    if (r.ok) {
      // ttfl-selfhost backend.
      try { const j = await r.json(); if (j && j.ok && j.service === 'ttfl-selfhost') return true; } catch { /* không phải selfhost */ }
    }
    // Original ttfl Studio (login-gated): /healthz 404, / trả HTML "ttfl Studio",
    // /api/overview trả 401 JSON "Chưa đăng nhập". Proxy tự handshake + login hộ.
    const ctrl2 = new AbortController();
    const timer2 = setTimeout(() => ctrl2.abort(), 3500);
    const home = await fetch(u + '/', { signal: ctrl2.signal, cache: 'no-store' });
    clearTimeout(timer2);
    if (!home.ok) return false;
    const html = await home.text();
    return /ttfl\s*Studio/i.test(html);
  } catch { return false; }
}
async function readMachineUrl() {
  if (Date.now() - machineCheckedAt < 30000) return machineUrl;
  machineCheckedAt = Date.now();
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    const r = await fetch(MACHINE_FILE + '?t=' + Date.now(), { signal: ctrl.signal, cache: 'no-store' });
    clearTimeout(timer);
    if (r.ok) {
      const j = await r.json();
      machineUrl = cleanOrigin(j && j.url);
    }
  } catch { /* giữ URL cũ */ }
  return machineUrl;
}
async function pickOrigin(opts) {
  const borrow = !!(opts && opts.borrow);
  const dyn = await readDynamicOrigin();
  const envList = String(process.env.TTFL_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const custom = cleanOrigin(opts && opts.custom);
  // Normal order: local tunnel (residential IP passes Turnstile for all sources)
  // -> GitHub Actions origin. "Câu trộm" mode (x-ttfl-borrow: 1) puts a custom
  // borrowed URL first, then env pool and the public instance pool from origins.json.
  // Machine opt-in: the local machine tunnel (FALLBACK_ORIGIN / TTFL_ORIGIN) is
  // only used when the request carries x-ttfl-local: 1 (UI toggle "Máy tôi").
  // Default traffic never touches killywilly's PC: GHA origin -> public pool.
  const localOn = !!(opts && opts.local);
  const machine = localOn ? [process.env.TTFL_ORIGIN, await readMachineUrl(), FALLBACK_ORIGIN] : [];
  const cloud = [dyn, ...envList, ...dynamicOrigins];
  const borrowedFirst = borrow ? [custom, ...envList] : [];
  const candidates = [...new Set([...borrowedFirst, ...machine, ...cloud]
    .map(cleanOrigin)
    .filter(Boolean))];
  for (const u of candidates) {
    if (await isTtflOrigin(u)) { ORIGIN = u; return u; }
  }
  return ORIGIN;
}
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const STATE_COOKIE = 'ttflx';
const STATE_TTL = 60 * 60 * 24 * 7;
// Backend khoá 24h khi vượt link quá nhanh / quá nhiều (xem ttfl_api_map.md: nhịp 1s dính ở lượt 3, nhịp 60s dính ở lượt 5).
// Cap ở 4 lượt/ngày/acc ẩn danh và tối đa 2 lượt nạp trong một request.
const SAFE_MAX_PASSES_PER_DAY = 4;
const TOPUP_MAX_ATTEMPTS = 2;
// Tài khoản dùng chung mặc định: origin rate-limit /api/auth/register (429) khi mỗi trình duyệt tự tạo acc mới.
// Có thể ghi đè bằng env TTFL_USER / TTFL_PASS (acc role user bất kỳ trên origin).
const DEFAULT_USER = process.env.TTFL_USER || 'ufatfymg';
const DEFAULT_PASS = process.env.TTFL_PASS || 'Zz31766337';

// ---------- cookie jar ----------
function jarFromString(s) {
  const m = new Map();
  if (!s) return m;
  for (const part of String(s).split(';')) {
    const p = part.trim();
    const i = p.indexOf('=');
    if (i > 0) m.set(p.slice(0, i).trim(), p.slice(i + 1).trim());
  }
  return m;
}
function jarToString(m) {
  return [...m].map(([k, v]) => k + '=' + v).join('; ');
}
function absorb(m, res) {
  const lines = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const line of lines) {
    const p = line.split(';')[0];
    const i = p.indexOf('=');
    if (i <= 0) continue;
    const k = p.slice(0, i).trim();
    const v = p.slice(i + 1).trim();
    if (v) m.set(k, v); else m.delete(k);
  }
}

// ---------- origin call ----------
async function originFetch(path, { method = 'GET', body, jar } = {}) {
  const headers = {
    'User-Agent': UA,
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
    'Origin': ORIGIN,
    'Referer': ORIGIN + '/',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
  };
  const ck = jarToString(jar);
  if (ck) headers.Cookie = ck;
  let payload;
  if (method !== 'GET' && method !== 'HEAD') {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body === undefined || body === null ? {} : body);
  }
  const res = await fetch(ORIGIN + path, { method, headers, body: payload, redirect: 'manual' });
  absorb(jar, res);
  const text = await res.text();
  let data = text;
  try { data = text ? JSON.parse(text) : {}; } catch { /* trang HTML / text thô */ }
  return { status: res.status, data };
}

// ---------- bot handshake ----------
function fnv1a(text) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
async function handshake(jar) {
  const c = await originFetch('/api/bot/challenge', { jar });
  if (c.status !== 200 || !c.data || typeof c.data !== 'object') throw new Error('bot/challenge HTTP ' + c.status);
  if (c.data.already) return;
  if (!c.data.challenge) throw new Error('bot/challenge thiếu challenge');
  const difficulty = Math.max(1, Math.min(8, Number(c.data.difficulty) || 4));
  const prefix = '0'.repeat(difficulty);
  const challenge = c.data.challenge;
  let nonce = 0;
  while (!fnv1a(challenge + ':' + nonce).startsWith(prefix)) nonce++;
  const v = await originFetch('/api/bot/verify', { method: 'POST', body: { challenge, nonce: String(nonce) }, jar });
  if (v.status !== 200) throw new Error('bot/verify HTTP ' + v.status);
}

// ---------- tài khoản ẩn danh ----------
function randName() {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = 'u';
  for (let i = 0; i < 7; i++) s += abc[Math.floor(Math.random() * abc.length)];
  return s;
}
function randPass() {
  let s = 'Zz';
  for (let i = 0; i < 8; i++) s += Math.floor(Math.random() * 10);
  return s;
}
async function registerAccount(jar) {
  const u = randName();
  const p = randPass();
  const r = await originFetch('/api/auth/register', { method: 'POST', body: { username: u, password: p }, jar });
  if (r.status !== 200) throw new Error('register HTTP ' + r.status);
  const l = await originFetch('/api/auth/login', { method: 'POST', body: { username: u, password: p }, jar });
  if (l.status !== 200) throw new Error('login HTTP ' + l.status);
  return { u, p };
}

// ---------- gate pass (server tự làm) ----------
// YeuMoney: trang short link nhúng DATA_SEN + userlink; POST /quangly/load_nv_nhanh.php trả về
// <script>window.location.href = '<origin>/?gate=<TOKEN>'</script>. Lấy TOKEN từ đó rồi mới verify.
async function resolveYeuMoney(shortUrl) {
  const ym = new Map();
  const ymGet = async (url, opts = {}) => {
    const headers = {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
    };
    const ck = jarToString(ym);
    if (ck) headers.Cookie = ck;
    const res = await fetch(url, { method: opts.method || 'GET', headers: { ...headers, ...(opts.headers || {}) }, body: opts.body, redirect: 'manual' });
    absorb(ym, res);
    const text = await res.text();
    return { status: res.status, text, headers: res.headers };
  };
  const pageUrl = new URL(shortUrl);
  const page = await ymGet(pageUrl.toString());
  if (page.status !== 200) return null;
  const sen = (page.text.match(/DATA_SEN\s*=\s*['"]([^'"]+)['"]/) || [])[1];
  const user = (page.text.match(/userlink\s*=\s*"([^"]*)"/) || [])[1] || '';
  if (sen) {
    const body = new URLSearchParams({ user }).toString();
    const r = await ymGet(new URL('/quangly/load_nv_nhanh.php' + sen, pageUrl.origin).toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Origin': pageUrl.origin,
        'Referer': pageUrl.toString(),
      },
      body,
    });
    const m = r.text.match(/window\.location\.href\s*=\s*['"]([^'"]+)['"]/);
    if (m) {
      try {
        const dest = new URL(m[1].replace(/\\\//g, '/'), pageUrl.origin);
        const gate = dest.searchParams.get('gate');
        if (gate) return { token: gate };
      } catch { /* thử fallback bên dưới */ }
    }
  }
  // Dự phòng: nếu URL short link là dạng bọc link đích sẵn trong query (?url=...).
  try {
    const inner = new URL(pageUrl.searchParams.get('url'));
    const gate = inner.searchParams.get('gate');
    if (gate) return { token: gate };
  } catch { /* không phải dạng cũ */ }
  return null;
}
async function gatePass(jar) {
  const s = await originFetch('/api/gate/start', { method: 'POST', body: {}, jar });
  if (s.status !== 200 || !s.data || !s.data.url) return false;
  let tok = null;
  try {
    const outer = new URL(s.data.url);
    // LayMa cũ: url lồng ?url=<inner> và token nằm ở inner.gate
    const innerRaw = outer.searchParams.get('url');
    if (innerRaw) {
      try {
        const inner = new URL(innerRaw);
        tok = inner.searchParams.get('gate');
      } catch { tok = null; }
    }
    // YeuMoney: short link -> load_nv_nhanh -> dest ?gate=TOKEN
    if (!tok) {
      const hit = await resolveYeuMoney(s.data.url);
      if (hit && hit.token) tok = hit.token;
    }
  } catch { tok = null; }
  if (!tok) return false;
  // Bắt buộc ghé /?gate=TOKEN trước khi verify, nếu không backend ban 24h.
  await originFetch('/?gate=' + encodeURIComponent(tok), { jar });
  const v = await originFetch('/api/gate/verify', { method: 'POST', body: { token: tok }, jar });
  return v.status === 200 && !!(v.data && v.data.ok);
}
async function autoTopUp(jar, need) {
  let didPass = false;
  for (let i = 0; i < TOPUP_MAX_ATTEMPTS; i++) {
    const g = await originFetch('/api/gate/status', { jar });
    if (g.status !== 200 || !g.data || g.data.admin) break;
    if (g.data.buff_left >= need) break;
    if (g.data.passes_left <= 0) break;
    if (g.data.passes_used >= SAFE_MAX_PASSES_PER_DAY) break;
    const ok = await gatePass(jar);
    if (!ok) break;
    didPass = true;
  }
  return didPass;
}

// ---------- state cookie ----------
function readState(req) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const p = part.trim();
    const i = p.indexOf('=');
    if (i > 0 && p.slice(0, i).trim() === STATE_COOKIE) {
      try {
        const o = JSON.parse(Buffer.from(p.slice(i + 1).trim(), 'base64url').toString('utf8'));
        if (o && typeof o === 'object') return o;
      } catch { /* cookie rác → coi như chưa có state */ }
    }
  }
  return null;
}
function writeState(res, state, jar) {
  const payload = JSON.stringify({ u: state.u, p: state.p, jar: jarToString(jar) });
  const val = Buffer.from(payload, 'utf8').toString('base64url');
  res.setHeader('Set-Cookie', STATE_COOKIE + '=' + val + '; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=' + STATE_TTL);
}

// ---------- path ----------
function resolvePath(req) {
  const u = new URL(req.url || '/', 'http://local');
  const sp = new URLSearchParams(u.search || '');
  // Vercel rewrite đưa đường dẫn gốc vào query __path (vercel.json) — ưu tiên nó.
  let captured = sp.get('__path');
  if (captured === null && req.query && req.query.__path !== undefined) {
    captured = Array.isArray(req.query.__path) ? req.query.__path.join('/') : String(req.query.__path);
  }
  sp.delete('__path');
  let pathname = u.pathname;
  if (captured) {
    pathname = captured.startsWith('/api') ? captured : '/api/' + captured.replace(/^\/+/, '');
  } else if (pathname !== '/api' && !pathname.startsWith('/api/')) {
    const seg = req.query && req.query.path;
    const arr = Array.isArray(seg) ? seg : (seg ? [seg] : []);
    const rebuilt = arr.map((s) => encodeURIComponent(String(s))).join('/');
    if (rebuilt) pathname = '/api/' + rebuilt;
  }
  const qs = sp.toString();
  return { pathname, search: qs ? '?' + qs : '' };
}

module.exports = async function handler(req, res) {
  try {
    const { pathname, search } = resolvePath(req);
    if (pathname !== '/api' && !pathname.startsWith('/api/')) {
      res.status(404).json({ ok: false, error: 'not found' });
      return;
    }
    if (pathname === '/api/__probe') {
      await require('./probe')(req, res);
      return;
    }
    await pickOrigin({
    borrow: String(req.headers['x-ttfl-borrow'] || '') === '1',
    custom: String(req.headers['x-ttfl-origin'] || '').trim(),
    local: String(req.headers['x-ttfl-local'] || '') === '1',
  });

    const method = (req.method || 'GET').toUpperCase();
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    if (body === undefined || body === null) body = {};

    const state = readState(req) || {};
    const jar = jarFromString(state.jar);

    async function repair() {
      await handshake(jar);
      const candidates = [];
      if (state.u && state.p) candidates.push({ u: state.u, p: state.p });
      if (DEFAULT_USER && DEFAULT_PASS && (state.u !== DEFAULT_USER || state.p !== DEFAULT_PASS)) {
        candidates.push({ u: DEFAULT_USER, p: DEFAULT_PASS });
      }
      for (const c of candidates) {
        const l = await originFetch('/api/auth/login', { method: 'POST', body: { username: c.u, password: c.p }, jar });
        if (l.status === 200) { state.u = c.u; state.p = c.p; return; }
      }
      const creds = await registerAccount(jar);
      state.u = creds.u;
      state.p = creds.p;
    }
    const forward = () => originFetch(pathname + search, { method, body: method === 'GET' || method === 'HEAD' ? undefined : body, jar });

    const isBuffPost = method === 'POST' && pathname === '/api/buff/request';
    const isBuffList = method === 'GET' && pathname === '/api/buff/requests';
    const units = Math.max(1, Math.min(50, parseInt(body && body.units, 10) || 1));

    // Chưa có phiên ẩn danh → dựng acc mới (handshake + register + login).
    if (!state.u || !jar.get('ttfl_session')) await repair();

    // Gửi buff: nạp lượt trước rồi mới chuyển tiếp để backend không từ chối vì thiếu lượt.
    if (isBuffPost) await autoTopUp(jar, units);

    let r = await forward();

    // Phiên hết hạn / thiếu cookie bot → sửa rồi gửi lại một lần.
    if (r.status === 401 || (r.status === 403 && r.data && r.data.bot_required)) {
      await repair();
      if (isBuffPost) await autoTopUp(jar, units);
      r = await forward();
    }

    // Trang buff/requests: buff_left = 0 mà còn lượt vượt link → tự nạp rồi trả dữ liệu mới.
    if (isBuffList && r.status === 200 && r.data && !r.data.admin &&
        r.data.buff_left === 0 && r.data.passes_left > 0 && r.data.passes_used < SAFE_MAX_PASSES_PER_DAY) {
      const did = await autoTopUp(jar, 1);
      if (did) r = await forward();
    }

    writeState(res, state, jar);
    res.setHeader('Cache-Control', 'no-store');
    if (r.data && typeof r.data === 'object') res.status(r.status).json(r.data);
    else res.status(r.status).send(typeof r.data === 'string' ? r.data : '');
  } catch (err) {
    res.status(502).json({ ok: false, error: 'proxy: ' + (err && err.message ? err.message : String(err)) });
  }
};
