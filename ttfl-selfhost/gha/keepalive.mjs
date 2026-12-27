// GHA keepalive — chạy trong GitHub Actions: restore/snapshot state qua GitHub API,
// publish origin.json (cloudflared tunnel) cho Vercel proxy, giữ job sống tới TTL.
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SELF = dirname(HERE);
const DATA_DIR = join(SELF, 'data');
const DB_PATH = join(DATA_DIR, 'ttfl.db');
const REPO = process.env.GITHUB_REPOSITORY || 'ductienalpha/ttfl-studio';
const TOKEN = process.env.GH_TOKEN || '';
const API = 'https://api.github.com/repos/' + REPO + '/contents/';
const STATE_DIR = 'ttfl-state';
// State lives on its own branch so every snapshot/origin commit does NOT trigger a
// Vercel production deploy on main (which rate-limits the Hobby plan).
const STATE_BRANCH = 'ttfl-state';
const SERVE_TTL_MS = Number(process.env.TTFL_GHA_TTL_MS || 340 * 60 * 1000);

function ghHeaders() {
  return {
    Authorization: 'Bearer ' + TOKEN,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'ttfl-gha',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

async function ghGet(path) {
  const r = await fetch(API + path + '?ref=' + STATE_BRANCH + '&t=' + Date.now(), { headers: ghHeaders(), cache: 'no-store' });
  if (!r.ok) return null;
  return r.json();
}

async function ghPut(path, buf, message) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const cur = await ghGet(path);
      const body = { message, content: Buffer.from(buf).toString('base64'), branch: STATE_BRANCH };
      if (cur && cur.sha) body.sha = cur.sha;
      const r = await fetch(API + path, {
        method: 'PUT',
        headers: { ...ghHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (r.ok) return true;
      if (r.status === 409 || r.status === 422) { await sleep(1500 * (attempt + 1)); continue; }
      console.log('[gha] put', path, 'http', r.status, (await r.text()).slice(0, 160));
      return false;
    } catch (e) {
      console.log('[gha] put', path, 'err', e && e.message);
      await sleep(1500 * (attempt + 1));
    }
  }
  return false;
}

async function rawGet(path) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(`https://raw.githubusercontent.com/${REPO}/${STATE_BRANCH}/${path}?t=${Date.now()}`, { cache: 'no-store' });
      if (r.ok) return Buffer.from(await r.arrayBuffer());
      if (r.status === 404) return null;
    } catch { /* retry */ }
    await sleep(1500 * (attempt + 1));
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function restore() {
  mkdirSync(DATA_DIR, { recursive: true });
  const db = await rawGet(STATE_DIR + '/ttfl.db');
  if (db && db.length > 0) {
    writeFileSync(DB_PATH, db);
    try { rmSync(DB_PATH + '-wal', { force: true }); rmSync(DB_PATH + '-shm', { force: true }); } catch { /* ignore */ }
    console.log('[gha] restored db', db.length, 'bytes');
  } else {
    console.log('[gha] no db snapshot — fresh state');
  }
  const cd = await rawGet(STATE_DIR + '/cooldowns.json');
  if (cd) {
    writeFileSync(join(DATA_DIR, 'cooldowns.json'), cd);
    console.log('[gha] restored cooldowns');
  }
}

async function snapshot() {
  if (!existsSync(DB_PATH)) return;
  const tmp = join(DATA_DIR, 'snapshot.tmp.db');
  try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(DB_PATH);
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    db.close();
    let ok = false;
    for (let i = 0; i < 3 && !ok; i++) {
      ok = await ghPut(STATE_DIR + '/ttfl.db', readFileSync(tmp), 'state: db snapshot');
      if (!ok) await sleep(2000);
    }
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    const cdPath = join(DATA_DIR, 'cooldowns.json');
    if (existsSync(cdPath)) {
      await ghPut(STATE_DIR + '/cooldowns.json', readFileSync(cdPath), 'state: cooldowns');
    }
  } catch (e) {
    console.log('[gha] snapshot err', e && e.message);
  }
}

async function publishOrigin(url) {
  const payload = JSON.stringify({ url, updatedAt: new Date().toISOString(), repo: REPO }) + '\n';
  for (let i = 0; i < 3; i++) {
    if (await ghPut(STATE_DIR + '/origin.json', payload, 'state: origin ' + url)) {
      console.log('[gha] origin published', url);
      return true;
    }
    await sleep(2000);
  }
  return false;
}

async function serve() {
  const url = (process.env.ORIGIN_URL || '').trim().replace(/\/+$/, '');
  if (!url) { console.error('[gha] ORIGIN_URL empty'); process.exit(1); }
  const started = Date.now();
  await publishOrigin(url);
  let lastSnap = Date.now();
  let lastOrigin = Date.now();
  let fails = 0;
  while (true) {
    await sleep(15000);
    const elapsed = Date.now() - started;
    if (elapsed >= SERVE_TTL_MS) {
      console.log('[gha] TTL reached — final snapshot, exit');
      await snapshot();
      break;
    }
    if (elapsed - (lastOrigin - started) >= 5 * 60 * 1000) {
      lastOrigin = Date.now();
      await publishOrigin(url).catch(() => {});
    }
    if (elapsed - (lastSnap - started) >= 2 * 60 * 1000) {
      lastSnap = Date.now();
      await snapshot();
    }
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const r = await fetch('http://127.0.0.1:8787/healthz', { signal: ctrl.signal, cache: 'no-store' });
      clearTimeout(timer);
      if (r.ok) { fails = 0; } else { fails++; }
    } catch {
      fails++;
    }
    if (fails >= 5) {
      console.log('[gha] server unhealthy — exit');
      await snapshot();
      process.exit(1);
    }
  }
}

const mode = process.argv[2] || 'serve';
if (mode === 'restore') await restore();
else if (mode === 'snapshot') await snapshot();
else if (mode === 'serve') await serve();
else { console.error('usage: keepalive.mjs restore|snapshot|serve'); process.exit(2); }
process.exit(0);
