// server.mjs — self-hosted ttfl Studio backend + static frontend
// Full API contract of the origin Flask app, no login gate, unlimited direct buffs.
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join, extname, dirname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  db, DATA_DIR, gateConfig, setConfig, gateStatus, vnDay, vnTime, resetInVN, now,
  getUser, ensureUser, hashPassword, verifyPassword, signedToken, readSigned,
  addLog, SOURCE_IDS,
} from './db.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(HERE, 'public');
const PORT = Number(process.env.PORT || process.env.SERVER_PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const AUTO_USER = (process.env.TTFL_AUTO_USER || 'ufatfymg').toLowerCase();
const SESSION_TTL = 60 * 60 * 24 * 30;
const BOT_TTL = 60 * 60 * 24 * 7;
const RUNNER_FILE = join(DATA_DIR, 'runner.json');

const SOURCES = [
  { id: 'tikfollowers', kind: 'TikFollowers.com', name: 'TikFollowers', note: 'Followers · Likes · Views · Turnstile' },
  { id: 'tikfames', kind: 'TikFames.com', name: 'TikFames', note: 'Followers · Likes · Views · Turnstile' },
  { id: 'leofame', kind: 'LeoFame.com', name: 'LeoFame', note: 'Followers +20 · ~20h' },
  { id: 'fameviso', kind: 'FameViso.com', name: 'FameViso', note: 'Followers/Likes/Views · ~12h/IP' },
  { id: 'naizop', kind: 'Naizop.com', name: 'Naizop', note: 'Followers +10 · ~12h · API trực tiếp' },
];

// ---------- runner child management ----------
let runnerChild = null;
let shuttingDown = false;
const SPAWN_RUNNER = process.env.TTFL_SPAWN_RUNNER !== '0';

function startRunner() {
  if (!SPAWN_RUNNER || runnerChild || shuttingDown) return;
  const script = join(HERE, 'runner.mjs');
  if (!existsSync(script)) return;
  runnerChild = spawn(process.execPath, [script], {
    cwd: HERE,
    env: { ...process.env, TTFL_SPAWNED: '1' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  runnerChild.on('exit', (code, signal) => {
    runnerChild = null;
    if (!shuttingDown) setTimeout(() => { startRunner(); }, 3000);
  });
}
function restartRunner() {
  try { writeFileSync(join(DATA_DIR, 'restart.flag'), String(Date.now())); } catch { /* ignore */ }
  if (runnerChild) { try { runnerChild.kill(); } catch { /* ignore */ } }
  else setTimeout(startRunner, 500);
  addLog('info', 'Đã yêu cầu khởi động lại runner');
}

// ---------- http helpers ----------
function setCookie(res, name, value, maxAge) {
  const secure = res._secure ? '; Secure' : '';
  const v = value === null ? name + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' + secure
    : name + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAge + secure;
  const prev = res.getHeader('Set-Cookie');
  const list = prev ? (Array.isArray(prev) ? prev : [prev]) : [];
  list.push(v);
  res.setHeader('Set-Cookie', list);
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => { size += c.length; if (size <= 2 * 1024 * 1024) chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

// ---------- sessions / auth ----------
function sessionFromReq(req) {
  const cookies = parseCookies(req);
  const sess = readSigned(cookies.ttfl_session);
  if (!sess || !sess.username) return null;
  const user = getUser(sess.username);
  if (!user) return null;
  if (isBanned(user)) return null;
  return { ...sess, role: user.role };
}
function isBanned(user) {
  if (!user || !user.banned) return false;
  if (user.banned_until && user.banned_until <= now()) {
    db.prepare('UPDATE users SET banned = 0, banned_until = 0, ban_reason = \'\' WHERE username = ?').run(user.username);
    user.banned = 0; user.banned_until = 0;
    return false;
  }
  return true;
}
function issueSession(res, user) {
  const token = signedToken({
    username: user.username, role: user.role, gate_ok: true, gate_at: now(), gate_day: vnDay(),
    exp: now() + SESSION_TTL,
  });
  setCookie(res, 'ttfl_session', token, SESSION_TTL);
}
function currentUser(req, res) {
  const sess = sessionFromReq(req);
  if (sess) {
    const user = getUser(sess.username);
    if (user) return { session: sess, user };
  }
  // Zero-login: every visitor is auto-signed into the shared admin account.
  const auto = getUser(AUTO_USER);
  if (auto && !isBanned(auto)) {
    issueSession(res, auto);
    return { session: { username: auto.username, role: auto.role }, user: auto };
  }
  return { session: null, user: null };
}
function requireUser(req, res) {
  const { user } = currentUser(req, res);
  if (!user) { json(res, 401, { ok: false, error: 'Chưa đăng nhập' }); return null; }
  return user;
}
function requireAdmin(req, res) {
  const user = requireUser(req, res);
  if (!user) return null;
  if (user.role !== 'admin') { json(res, 403, { ok: false, error: 'Chỉ admin mới có quyền' }); return null; }
  return user;
}

// ---------- bot proof-of-work ----------
const botChallenges = new Map();
function fnv1a(text) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return (h >>> 0).toString(16).padStart(8, '0');
}
function hasBotCookie(req) {
  const t = readSigned(parseCookies(req).ttfl_bot);
  return !!(t && t.bot === true);
}
function botChallenge() {
  const challenge = randomBytes(16).toString('hex');
  const c = { challenge, difficulty: 4, exp: now() + 300 };
  botChallenges.set(challenge, c);
  if (botChallenges.size > 5000) {
    const cutoff = now() - 600;
    for (const [k, v] of botChallenges) if (v.exp < cutoff) botChallenges.delete(k);
  }
  return c;
}

// ---------- domain helpers ----------
const RE_USERNAME = /^[A-Za-z0-9_.]{1,64}$/;
function normalizeUsername(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  s = s.replace(/^https?:\/\/(www\.|m\.)?tiktok\.com\/@?/i, '').split(/[/?#]/)[0];
  s = s.replace(/^@/, '').trim();
  return s;
}
function isVideoUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return /(^|\.)tiktok\.com$/i.test(u.hostname) && /\/video\/\d+/.test(u.pathname);
  } catch { return false; }
}
function videoIdOf(raw) {
  const m = String(raw || '').match(/\/video\/(\d+)/);
  return m ? m[1] : '';
}
function parseState(raw) {
  try { const o = JSON.parse(raw || '{}'); return o && typeof o === 'object' ? o : {}; } catch { return {}; }
}
function decorateTarget(row) {
  const state = parseState(row.state);
  const sources = {};
  for (const id of SOURCE_IDS) {
    const st = state.sources && state.sources[id] ? state.sources[id] : {};
    sources[id] = { next_at: st.next_at || 0, last_amount: st.last_amount || 0, ...(st.stopped ? { stopped: true } : {}) };
  }
  const followers = row.followers != null ? row.followers : null;
  const cap = row.cap != null ? row.cap : null;
  return {
    username: row.username,
    user_id: row.user_id || '',
    followers,
    cap,
    capped: !!(cap && followers != null && followers >= cap),
    sources,
  };
}
function decorateVideo(row) {
  const state = parseState(row.state);
  const sources = {};
  for (const s of ['tikfollowers', 'tikfames', 'fameviso']) {
    for (const k of ['likes', 'views', 'shares']) {
      const key = s + ':' + k;
      const st = state.sources && state.sources[key] ? state.sources[key] : {};
      sources[key] = { next_at: st.next_at || 0, last_amount: st.last_amount || 0, ...(st.stopped ? { stopped: true } : {}) };
    }
  }
  return { id: row.video_id || videoIdOf(row.url), url: row.url, sources };
}
function requestOut(row) {
  return {
    id: row.id, owner: row.owner, kind: row.kind, value: row.value,
    units: row.units, units_done: row.units_done, status: row.status,
    charged: !!row.charged, amount: row.amount, source: row.source, note: row.note,
    created_at: row.created_at, updated_at: row.updated_at,
    done_at: row.done_at === undefined ? null : row.done_at,
  };
}
function isUnlimited(user) { return true; }
function getRunnerState() {
  let info = null;
  try { info = JSON.parse(readFileSync(RUNNER_FILE, 'utf8')); } catch { /* not running yet */ }
  const alive = !!(info && info.ts && Date.now() - info.ts * 1000 < 20000);
  return {
    alive,
    pids: info && info.pid ? [info.pid] : [],
    solver: !!(alive && info.browserReady),
    info,
  };
}

// ---------- API ----------
async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = (req.method || 'GET').toUpperCase();
  const body = method === 'GET' || method === 'HEAD' ? {} : await readJson(req);

  // --- bot handshake ---
  if (pathname === '/api/bot/challenge' && method === 'GET') {
    if (hasBotCookie(req)) return json(res, 200, { already: true });
    const c = botChallenge();
    return json(res, 200, { challenge: c.challenge, difficulty: c.difficulty, ttl: 300 });
  }
  if (pathname === '/api/bot/verify' && method === 'POST') {
    const challenge = String(body.challenge || '');
    const nonce = String(body.nonce == null ? '' : body.nonce);
    const rec = botChallenges.get(challenge);
    if (!rec || rec.exp < now()) return json(res, 400, { ok: false, error: 'Thử thách hết hạn' });
    if (!/^\d+$/.test(nonce)) return json(res, 400, { ok: false, error: 'Nonce không hợp lệ' });
    if (!fnv1a(challenge + ':' + nonce).startsWith('0'.repeat(rec.difficulty))) {
      return json(res, 400, { ok: false, error: 'Xác minh trình duyệt thất bại' });
    }
    botChallenges.delete(challenge);
    setCookie(res, 'ttfl_bot', signedToken({ bot: true, exp: now() + BOT_TTL }), BOT_TTL);
    return json(res, 200, { ok: true });
  }

  // --- auth ---
  if (pathname === '/api/auth/register' && method === 'POST') {
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!/^[a-z0-9_.-]{3,32}$/.test(username)) return json(res, 400, { ok: false, error: 'Username 3-32 ký tự a-z 0-9 _ . -' });
    if (password.length < 6) return json(res, 400, { ok: false, error: 'Mật khẩu tối thiểu 6 ký tự' });
    if (getUser(username)) return json(res, 409, { ok: false, error: 'Username đã tồn tại' });
    const t = now();
    db.prepare('INSERT INTO users(username, password_hash, role, created_at, credits_day, last_login) VALUES(?,?,?,?,?,?)')
      .run(username, hashPassword(password), 'user', t, vnDay(), t);
    const user = getUser(username);
    issueSession(res, user);
    addLog('ok', `Tài khoản mới: ${username}`, username);
    return json(res, 200, { ok: true, role: 'user', username });
  }
  if (pathname === '/api/auth/login' && method === 'POST') {
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    const user = getUser(username);
    if (!user || !verifyPassword(password, user.password_hash)) {
      return json(res, 401, { ok: false, error: 'Sai username hoặc mật khẩu' });
    }
    if (isBanned(user)) {
      const until = user.banned_until ? new Date(user.banned_until * 1000).toLocaleString('vi-VN') : '';
      return json(res, 403, { ok: false, error: 'Tài khoản bị khoá' + (until ? ' đến ' + until : ''), banned: true });
    }
    db.prepare('UPDATE users SET last_login = ? WHERE username = ?').run(now(), username);
    issueSession(res, user);
    return json(res, 200, { ok: true, role: user.role, username: user.username });
  }
  if (pathname === '/api/auth/me' && method === 'GET') {
    const { user } = currentUser(req, res);
    if (!user) return json(res, 200, { logged_in: false });
    return json(res, 200, { logged_in: true, username: user.username, role: user.role, gate_required: false, gate_verified: true });
  }
  if (pathname === '/api/auth/logout' && method === 'POST') {
    setCookie(res, 'ttfl_session', null, 0);
    return json(res, 200, { ok: true });
  }
  if (pathname === '/api/auth/change-password' && method === 'POST') {
    const user = requireUser(req, res);
    if (!user) return;
    if (!verifyPassword(String(body.old_password || ''), user.password_hash)) {
      return json(res, 400, { error: 'Mật khẩu cũ không đúng' });
    }
    const np = String(body.new_password || '');
    if (np.length < 6) return json(res, 400, { error: 'Mật khẩu mới tối thiểu 6 ký tự' });
    db.prepare('UPDATE users SET password_hash = ? WHERE username = ?').run(hashPassword(np), user.username);
    addLog('ok', `Đổi mật khẩu: ${user.username}`, user.username);
    return json(res, 200, { ok: true });
  }

  // All other API routes require the bot cookie, exactly like the origin.
  if (!hasBotCookie(req)) return json(res, 403, { ok: false, bot_required: true, error: 'Xác minh trình duyệt trước' });

  // --- gate (direct mode: no link skip, unlimited) ---
  if (pathname === '/api/gate/status' && method === 'GET') {
    const user = requireUser(req, res);
    if (!user) return;
    return json(res, 200, gateStatus(user));
  }
  if (pathname === '/api/gate/start' && method === 'POST') {
    const user = requireUser(req, res);
    if (!user) return;
    return json(res, 200, { ok: true, disabled: true, url: null, expires_in: 0 });
  }
  if (pathname === '/api/gate/verify' && method === 'POST') {
    const user = requireUser(req, res);
    if (!user) return;
    const g = gateStatus(user);
    return json(res, 200, { ok: true, added: 0, buff_left: g.buff_left, passes_used: g.passes_used });
  }

  // --- overview ---
  if (pathname === '/api/overview' && method === 'GET') {
    const user = requireUser(req, res);
    if (!user) return;
    const rs = getRunnerState();
    const targets = db.prepare('SELECT * FROM targets WHERE stopped = 0 ORDER BY created_at ASC').all().map(decorateTarget);
    const stopped = db.prepare('SELECT * FROM targets WHERE stopped = 1 ORDER BY created_at ASC').all().map(decorateTarget);
    const videos = db.prepare('SELECT * FROM videos ORDER BY created_at ASC').all().map(decorateVideo);
    return json(res, 200, {
      caps: {},
      now: Date.now() / 1000,
      runner: { alive: rs.alive, pids: rs.pids },
      solver: rs.solver,
      sources: SOURCES,
      stopped,
      targets,
      videos,
    });
  }

  // --- logs ---
  if (pathname === '/api/logs' && method === 'GET') {
    const user = requireUser(req, res);
    if (!user) return;
    const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit'), 10) || 60));
    const rows = user.role === 'admin'
      ? db.prepare('SELECT * FROM logs ORDER BY id DESC LIMIT ?').all(limit)
      : db.prepare('SELECT * FROM logs WHERE owner = ? OR owner = \'\' ORDER BY id DESC LIMIT ?').all(user.username, limit);
    const items = rows.reverse().map(r => ({ time: r.time, kind: r.kind, message: r.message }));
    return json(res, 200, { items });
  }

  // --- buff requests ---
  if (pathname === '/api/buff/request' && method === 'POST') {
    const user = requireUser(req, res);
    if (!user) return;
    const kind = String(body.kind || '');
    if (kind !== 'followers' && kind !== 'video') return json(res, 400, { error: 'Loại buff không hợp lệ', ok: false });
    const unitsRaw = body.units === undefined || body.units === null ? 1 : body.units;
    const units = Number(unitsRaw);
    if (!Number.isInteger(units) || units < 1 || units > 50) return json(res, 400, { error: 'Số lượt buff phải là số nguyên từ 1 đến 50', ok: false });
    let value = String(body.value == null ? '' : body.value).trim();
    if (kind === 'followers') {
      value = normalizeUsername(value);
      if (!RE_USERNAME.test(value)) return json(res, 400, { error: 'Username TikTok không hợp lệ', ok: false });
    } else {
      if (!isVideoUrl(value)) return json(res, 400, { error: 'Link video TikTok không hợp lệ', ok: false });
    }
    if (!isUnlimited(user)) {
      // credit accounting reserved for non-admin mode; direct mode is unlimited
    }
    const t = now();
    const id = String(Date.now()) + String(Math.floor(Math.random() * 900) + 100);
    db.prepare(`INSERT INTO requests(id, owner, kind, value, units, units_done, status, charged, amount, source, note, created_at, updated_at, done_at)
      VALUES(?,?,?,?,?,0,'pending',0,0,'','Đang chờ runner',?,?,NULL)`)
      .run(id, user.username, kind, value, units, t, t);
    addLog('buff', `Nhận buff ${kind === 'video' ? 'video' : '@' + value} · ${units} lượt`, user.username);
    const row = db.prepare('SELECT * FROM requests WHERE id = ?').get(id);
    return json(res, 200, { ok: true, ...gateStatus(user), request: requestOut(row) });
  }
  if (pathname === '/api/buff/requests' && method === 'GET') {
    const user = requireUser(req, res);
    if (!user) return;
    const rows = user.role === 'admin'
      ? db.prepare('SELECT * FROM requests ORDER BY created_at DESC, rowid DESC LIMIT 500').all()
      : db.prepare('SELECT * FROM requests WHERE owner = ? ORDER BY created_at DESC, rowid DESC LIMIT 500').all(user.username);
    return json(res, 200, { ...gateStatus(user), requests: rows.map(requestOut) });
  }
  if (pathname === '/api/buff/requests/delete' && method === 'POST') {
    const user = requireUser(req, res);
    if (!user) return;
    const id = String(body.id || '');
    const row = db.prepare('SELECT * FROM requests WHERE id = ?').get(id);
    if (!row) return json(res, 404, { ok: false, error: 'Không tìm thấy yêu cầu' });
    if (row.owner !== user.username && user.role !== 'admin') return json(res, 403, { ok: false, error: 'Không có quyền xoá yêu cầu này' });
    if (row.status === 'running') return json(res, 409, { ok: false, error: 'Yêu cầu đang chạy, không thể xoá' });
    db.prepare('DELETE FROM requests WHERE id = ?').run(id);
    addLog('info', `Đã xoá yêu cầu ${id}`, user.username);
    return json(res, 200, { ok: true, ...gateStatus(user) });
  }
  if (pathname === '/api/buff/requests/retry' && method === 'POST') {
    const user = requireAdmin(req, res);
    if (!user) return;
    const id = String(body.id || '');
    const row = db.prepare('SELECT * FROM requests WHERE id = ?').get(id);
    if (!row) return json(res, 404, { ok: false, error: 'Không tìm thấy yêu cầu' });
    db.prepare("UPDATE requests SET status = 'pending', note = 'Đưa lại hàng chờ', units_done = 0, amount = 0, updated_at = ?, done_at = NULL WHERE id = ?").run(now(), id);
    addLog('info', `Thử lại yêu cầu ${id}`, user.username);
    return json(res, 200, { ok: true, ...gateStatus(user) });
  }

  // --- admin: gate config ---
  if (pathname === '/api/admin/gate-config') {
    const user = requireAdmin(req, res);
    if (!user) return;
    if (method === 'GET') {
      return json(res, 200, { ...gateConfig(), yeumoney_token_set: false });
    }
    if (method === 'POST') {
      const mx = parseInt(body.max_passes, 10);
      const cmin = parseInt(body.credits_min, 10);
      const cmax = parseInt(body.credits_max, 10);
      if (!Number.isInteger(mx) || mx < 1 || mx > 100) return json(res, 400, { ok: false, error: 'max_passes phải từ 1 đến 100' });
      if (!Number.isInteger(cmin) || !Number.isInteger(cmax) || cmin < 0 || cmax < cmin || cmax > 1000) {
        return json(res, 400, { ok: false, error: 'credits_min/credits_max không hợp lệ' });
      }
      setConfig('max_passes', mx); setConfig('credits_min', cmin); setConfig('credits_max', cmax);
      if (body.provider && ['layma', 'yeumoney', 'auto', 'none'].includes(body.provider)) setConfig('provider', body.provider);
      addLog('info', `Cập nhật cấu hình: ${mx} lượt/ngày · ${cmin}-${cmax} buff`);
      return json(res, 200, { ok: true, ...gateConfig(), yeumoney_token_set: false });
    }
  }

  // --- admin: users ---
  if (pathname === '/api/users' && method === 'GET') {
    const user = requireAdmin(req, res);
    if (!user) return;
    const rows = db.prepare('SELECT * FROM users ORDER BY created_at ASC').all();
    const today = vnDay();
    const dayStart = Math.floor(new Date(today + 'T00:00:00+07:00').getTime() / 1000);
    const users = rows.map(u => ({
      username: u.username, role: u.role, banned: !!u.banned,
      banned_until: u.banned_until || 0, ban_reason: u.ban_reason || '',
      passes_used: u.passes_used || 0, credits: u.credits || 0, last_login: u.last_login || 0,
    }));
    const stats = {
      total: users.length,
      admins: users.filter(u => u.role === 'admin').length,
      active_today: users.filter(u => (u.last_login || 0) >= dayStart).length,
      banned: users.filter(u => u.banned).length,
      credits_left: users.filter(u => u.role !== 'admin').reduce((a, u) => a + (u.credits || 0), 0),
      passes_today: users.reduce((a, u) => a + (u.passes_used || 0), 0),
    };
    return json(res, 200, { users, stats, config: gateConfig() });
  }
  if (pathname === '/api/users/create' && method === 'POST') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    const role = body.role === 'admin' ? 'admin' : 'user';
    if (!/^[a-z0-9_.-]{3,32}$/.test(username)) return json(res, 400, { ok: false, error: 'Username 3-32 ký tự a-z 0-9 _ . -' });
    if (password.length < 6) return json(res, 400, { ok: false, error: 'Mật khẩu tối thiểu 6 ký tự' });
    if (getUser(username)) return json(res, 409, { ok: false, error: 'Username đã tồn tại' });
    db.prepare('INSERT INTO users(username, password_hash, role, created_at, credits_day) VALUES(?,?,?,?,?)')
      .run(username, hashPassword(password), role, now(), vnDay());
    addLog('ok', `Admin tạo tài khoản ${username} (${role})`, admin.username);
    return json(res, 200, { ok: true, username, role });
  }
  if (pathname === '/api/users/credits' && method === 'POST') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const target = getUser(body.username);
    if (!target) return json(res, 404, { ok: false, error: 'Không tìm thấy người dùng' });
    const amount = parseInt(body.amount, 10);
    if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 1000) return json(res, 400, { ok: false, error: 'Số lượt phải khác 0 và trong khoảng ±1000' });
    const credits = Math.max(0, (target.credits || 0) + amount);
    db.prepare('UPDATE users SET credits = ? WHERE username = ?').run(credits, target.username);
    return json(res, 200, { ok: true, username: target.username, credits });
  }
  if (pathname === '/api/users/role' && method === 'POST') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const target = getUser(body.username);
    if (!target) return json(res, 404, { ok: false, error: 'Không tìm thấy người dùng' });
    if (target.username === 'admin' || target.username === AUTO_USER) return json(res, 400, { ok: false, error: 'Không thể đổi quyền tài khoản hệ thống' });
    const role = body.role === 'admin' ? 'admin' : 'user';
    db.prepare('UPDATE users SET role = ? WHERE username = ?').run(role, target.username);
    addLog('info', `Đổi quyền ${target.username} → ${role}`, admin.username);
    return json(res, 200, { ok: true, username: target.username, role });
  }
  if (pathname === '/api/users/reset_password' && method === 'POST') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const target = getUser(body.username);
    if (!target) return json(res, 404, { ok: false, error: 'Không tìm thấy người dùng' });
    const pw = String(body.password || '');
    if (pw.length < 6) return json(res, 400, { ok: false, error: 'Mật khẩu tối thiểu 6 ký tự' });
    db.prepare('UPDATE users SET password_hash = ? WHERE username = ?').run(hashPassword(pw), target.username);
    return json(res, 200, { ok: true, username: target.username });
  }
  if (pathname === '/api/users/ban' && method === 'POST') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const target = getUser(body.username);
    if (!target) return json(res, 404, { ok: false, error: 'Không tìm thấy người dùng' });
    if (target.username === 'admin' || target.username === admin.username) return json(res, 400, { ok: false, error: 'Không thể khoá tài khoản này' });
    const banned = !!body.banned;
    db.prepare('UPDATE users SET banned = ?, banned_until = 0, ban_reason = ? WHERE username = ?')
      .run(banned ? 1 : 0, banned ? 'admin' : '', target.username);
    addLog('info', `${banned ? 'Khoá' : 'Mở khoá'} ${target.username}`, admin.username);
    return json(res, 200, { ok: true, username: target.username, banned });
  }
  if (pathname === '/api/users/delete' && method === 'POST') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const target = getUser(body.username);
    if (!target) return json(res, 404, { ok: false, error: 'Không tìm thấy người dùng' });
    if (target.username === 'admin' || target.username === admin.username || target.username === AUTO_USER) {
      return json(res, 400, { ok: false, error: 'Không thể xoá tài khoản này' });
    }
    db.prepare('DELETE FROM users WHERE username = ?').run(target.username);
    addLog('info', `Xoá tài khoản ${target.username}`, admin.username);
    return json(res, 200, { ok: true });
  }

  // --- admin: targets ---
  if (pathname === '/api/targets/add' && method === 'POST') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const username = normalizeUsername(body.username);
    if (!RE_USERNAME.test(username)) return json(res, 400, { ok: false, error: 'Username TikTok không hợp lệ' });
    const key = username.toLowerCase();
    if (db.prepare('SELECT 1 FROM targets WHERE username = ?').get(key)) return json(res, 409, { ok: false, error: 'Tài khoản đã có trong danh sách' });
    db.prepare('INSERT INTO targets(username, user_id, followers, cap, stopped, state, created_at) VALUES(?,?,0,NULL,0,?,?)')
      .run(key, '', '{}', now());
    addLog('ok', `Thêm mục tiêu @${key}`, admin.username);
    return json(res, 200, { ok: true, username: key });
  }
  if (pathname === '/api/targets/cap' && method === 'POST') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const key = String(body.username || '').trim().toLowerCase();
    const row = db.prepare('SELECT * FROM targets WHERE username = ?').get(key);
    if (!row) return json(res, 404, { ok: false, error: 'Không tìm thấy mục tiêu' });
    let cap = null;
    if (body.cap !== null && body.cap !== undefined && body.cap !== '') {
      cap = parseInt(body.cap, 10);
      if (!Number.isInteger(cap) || cap < 0) return json(res, 400, { ok: false, error: 'Cap không hợp lệ' });
    }
    db.prepare('UPDATE targets SET cap = ? WHERE username = ?').run(cap, key);
    return json(res, 200, { ok: true, username: key, cap });
  }
  if (pathname === '/api/targets/stop' && method === 'POST') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const key = String(body.username || '').trim().toLowerCase();
    const row = db.prepare('SELECT * FROM targets WHERE username = ?').get(key);
    if (!row) return json(res, 404, { ok: false, error: 'Không tìm thấy mục tiêu' });
    db.prepare('UPDATE targets SET stopped = 1 WHERE username = ?').run(key);
    addLog('info', `Dừng @${key}`, admin.username);
    return json(res, 200, { ok: true, username: key, stopped: true });
  }
  if (pathname === '/api/targets/resume' && method === 'POST') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const key = String(body.username || '').trim().toLowerCase();
    const row = db.prepare('SELECT * FROM targets WHERE username = ?').get(key);
    if (!row) return json(res, 404, { ok: false, error: 'Không tìm thấy mục tiêu' });
    db.prepare('UPDATE targets SET stopped = 0 WHERE username = ?').run(key);
    addLog('info', `Bật lại @${key}`, admin.username);
    return json(res, 200, { ok: true, username: key, stopped: false });
  }

  // --- admin: videos ---
  if (pathname === '/api/videos/add' && method === 'POST') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const u = String(body.url || '').trim();
    if (!isVideoUrl(u)) return json(res, 400, { ok: false, error: 'Link video TikTok không hợp lệ' });
    if (db.prepare('SELECT 1 FROM videos WHERE url = ?').get(u)) return json(res, 409, { ok: false, error: 'Video đã có trong danh sách' });
    const id = videoIdOf(u);
    db.prepare('INSERT INTO videos(url, video_id, state, created_at) VALUES(?,?,?,?)').run(u, id, '{}', now());
    addLog('ok', `Thêm video ${id}`, admin.username);
    return json(res, 200, { ok: true, id, url: u });
  }
  if (pathname === '/api/videos/remove' && method === 'POST') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const u = String(body.url || '').trim();
    const row = db.prepare('SELECT * FROM videos WHERE url = ?').get(u);
    if (!row) return json(res, 404, { ok: false, error: 'Không tìm thấy video' });
    db.prepare('DELETE FROM videos WHERE url = ?').run(u);
    addLog('info', `Xoá video ${row.video_id || videoIdOf(u)}`, admin.username);
    return json(res, 200, { ok: true });
  }

  // --- admin: runner restart ---
  if (pathname === '/api/runner/restart' && method === 'POST') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    restartRunner();
    return json(res, 200, { ok: true });
  }

  return json(res, 404, { ok: false, error: 'Not found' });
}

// ---------- static ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8',
};
async function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = normalize(join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) return json(res, 404, { ok: false, error: 'not found' });
  try {
    const st = await stat(file);
    if (!st.isFile()) throw new Error('not a file');
    const data = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': extname(file) === '.html' ? 'no-store' : 'public, max-age=3600',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(data);
  } catch {
    // SPA fallback keeps `/?gate=...` and deep links on index.html
    if (!url.pathname.startsWith('/api/') && !extname(url.pathname)) {
      try {
        const html = await readFile(join(PUBLIC_DIR, 'index.html'));
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        return res.end(html);
      } catch { /* fallthrough */ }
    }
    json(res, 404, { ok: false, error: 'not found' });
  }
}

const server = http.createServer(async (req, res) => {
  res._secure = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  try {
    const url = new URL(req.url || '/', 'http://local');
    if (url.pathname === '/healthz') return json(res, 200, { ok: true, service: 'ttfl-selfhost', time: vnTime() });
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    return await serveStatic(req, res, url);
  } catch (err) {
    try { json(res, 500, { ok: false, error: 'server: ' + (err && err.message ? err.message : String(err)) }); } catch { /* ignore */ }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[ttfl] selfhost listening on http://${HOST}:${PORT}`);
  addLog('info', 'TTFL Studio self-hosted khởi động — chế độ buff trực tiếp (không login, không vượt link)');
});
startRunner();

function shutdown() {
  shuttingDown = true;
  if (runnerChild) { try { runnerChild.kill(); } catch { /* ignore */ } }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
