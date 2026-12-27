// lib/proxy.js — lõi proxy dùng chung (Node runtime, không cần dependency)
// Mỗi file trong api/** chỉ là vỏ re-export file này; req.url giữ nguyên đường dẫn gốc /api/...
// Vercel Functions không nhận file catch-all kiểu Next ([...path].js) nên route nào cũng có file riêng.
// Proxy /api/* sang backend gốc ttfl Studio. Phía server làm hộ trình duyệt:
//   1) Handshake bot (PoW FNV-1a) lấy cookie phiên ttfl_session.
//   2) Tự đăng ký + đăng nhập một tài khoản ẩn danh, nhớ trong cookie state ttflx.
//   3) Khi thiếu lượt buff: tự chạy /api/gate/start -> GET /?gate=<token> -> /api/gate/verify.
// Client không cần login, không cần vượt link.
'use strict';

const ORIGIN = (process.env.TTFL_ORIGIN || 'https://introduction-imagine-ceramic-inches.trycloudflare.com').replace(/\/+$/, '');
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
async function gatePass(jar) {
  const s = await originFetch('/api/gate/start', { method: 'POST', body: {}, jar });
  if (s.status !== 200 || !s.data || !s.data.url) return false;
  let tok = null;
  try {
    const outer = new URL(s.data.url);
    const inner = new URL(outer.searchParams.get('url'));
    tok = inner.searchParams.get('gate');
  } catch { tok = null; }
  if (!tok) return false;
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
