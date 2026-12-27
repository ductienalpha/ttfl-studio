// db.mjs — SQLite schema, seed, helpers (node:sqlite, Node >= 22.5)
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, scryptSync, timingSafeEqual, createHmac } from 'node:crypto';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.TTFL_DATA_DIR || join(HERE, 'data');
mkdirSync(DATA_DIR, { recursive: true });

export const DB_PATH = process.env.TTFL_DB || join(DATA_DIR, 'ttfl.db');
export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  username TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  banned INTEGER NOT NULL DEFAULT 0,
  banned_until INTEGER NOT NULL DEFAULT 0,
  ban_reason TEXT NOT NULL DEFAULT '',
  passes_used INTEGER NOT NULL DEFAULT 0,
  credits INTEGER NOT NULL DEFAULT 0,
  credits_day TEXT NOT NULL DEFAULT '',
  last_login INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  units INTEGER NOT NULL DEFAULT 1,
  units_done INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  charged INTEGER NOT NULL DEFAULT 0,
  amount INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  done_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status, created_at);
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL,
  owner TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS targets (
  username TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT '',
  followers INTEGER NOT NULL DEFAULT 0,
  cap INTEGER,
  stopped INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS videos (
  url TEXT PRIMARY KEY,
  video_id TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT 0
);
`);

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(String(password), salt, 32).toString('hex');
  return 'scrypt$' + salt + '$' + hash;
}
export function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const hash = scryptSync(String(password), parts[1], 32);
  const want = Buffer.from(parts[2], 'hex');
  return hash.length === want.length && timingSafeEqual(hash, want);
}

export function getConfig(key, fallback = null) {
  const row = db.prepare('SELECT value FROM config WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return row.value; }
}
export function setConfig(key, value) {
  db.prepare('INSERT INTO config(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

export function secret() {
  let s = getConfig('secret');
  if (!s) { s = randomBytes(32).toString('hex'); setConfig('secret', s); }
  return s;
}

export function sign(value) {
  return createHmac('sha256', secret()).update(value).digest('base64url');
}
export function signedToken(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return payload + '.' + sign(payload);
}
export function readSigned(token) {
  if (!token || typeof token !== 'string') return null;
  const i = token.lastIndexOf('.');
  if (i <= 0) return null;
  const payload = token.slice(0, i);
  const sig = token.slice(i + 1);
  const want = sign(payload);
  if (sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  try {
    const obj = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (obj && typeof obj === 'object' && (!obj.exp || obj.exp > Date.now() / 1000)) return obj;
  } catch { /* invalid token */ }
  return null;
}

export function now() { return Math.floor(Date.now() / 1000); }
export function vnDay(ts = Date.now()) {
  const d = new Date(ts + 7 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}
export function vnTime(ts = Date.now()) {
  const d = new Date(ts + 7 * 3600 * 1000);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}
export function resetInVN(ts = Date.now()) {
  const d = new Date(ts + 7 * 3600 * 1000);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - 7 * 3600 * 1000;
  return Math.max(0, Math.floor((next - ts) / 1000));
}

export function addLog(kind, message, owner = '') {
  db.prepare('INSERT INTO logs(time, kind, message, owner) VALUES(?,?,?,?)').run(vnTime(), kind, String(message), owner);
  // keep the table bounded
  db.exec('DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY id DESC LIMIT 5000)');
}

export function getUser(username) {
  return db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').toLowerCase());
}

export function ensureUser(username, password, role = 'user') {
  const u = String(username || '').toLowerCase();
  if (!u) return null;
  const existing = getUser(u);
  if (existing) return existing;
  const t = now();
  db.prepare('INSERT INTO users(username, password_hash, role, created_at, credits_day) VALUES(?,?,?,?,?)')
    .run(u, hashPassword(password), role, t, vnDay());
  return getUser(u);
}

// Seed: auto-login account (admin) + origin shared account.
const AUTO_USER = (process.env.TTFL_AUTO_USER || 'ufatfymg').toLowerCase();
const AUTO_PASS = process.env.TTFL_PASS || 'Zz31766337';
ensureUser(AUTO_USER, AUTO_PASS, 'admin');
ensureUser('admin', process.env.TTFL_ADMIN_PASS || 'admin123456', 'admin');
if (getConfig('max_passes') === null) setConfig('max_passes', 5);
if (getConfig('credits_min') === null) setConfig('credits_min', 15);
if (getConfig('credits_max') === null) setConfig('credits_max', 22);
if (getConfig('provider') === null) setConfig('provider', 'none');

export const SOURCE_IDS = ['tikfollowers', 'tikfames', 'leofame', 'fameviso'];
export function gateConfig() {
  return {
    max_passes: Number(getConfig('max_passes') ?? 5),
    credits_min: Number(getConfig('credits_min') ?? 15),
    credits_max: Number(getConfig('credits_max') ?? 22),
    provider: String(getConfig('provider') ?? 'none'),
  };
}
// Unlimited direct mode: no link gate, no credit accounting.
export function gateStatus(user) {
  const day = vnDay();
  return {
    admin: true,
    buff_left: 999999,
    passes_used: 0,
    passes_left: 0,
    max_passes: gateConfig().max_passes,
    credits_min: gateConfig().credits_min,
    credits_max: gateConfig().credits_max,
    required: false,
    verified: true,
    day,
    reset_in: resetInVN(),
  };
}
