// runner.mjs — worker: consumes pending buff requests from SQLite and drives the
// four community buff sites through a real Chromium (playwright-core).
// Heartbeat: data/runner.json { ts, pid, browserReady }. Restart: data/restart.flag.
import { writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, DATA_DIR, addLog, now, vnTime } from './db.mjs';
import { runSource, startBrowser, stopBrowser, browserReady, browserLastError } from './sources.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER_FILE = join(DATA_DIR, 'runner.json');
const RESTART_FILE = join(DATA_DIR, 'restart.flag');
// TTFL_SOURCE_ORDER overrides the try order (e.g. cloud runners where Turnstile blocks
// tikfollowers/tikfames: 'leofame,fameviso,tikfollowers,tikfames').
const ALL_SOURCES = ['tikfollowers', 'tikfames', 'leofame', 'fameviso', 'naizop'];
const SOURCES = (() => {
  const raw = String(process.env.TTFL_SOURCE_ORDER || '').split(',').map(s => s.trim()).filter(s => ALL_SOURCES.includes(s));
  const ordered = [...new Set(raw)];
  return ordered.length ? [...ordered, ...ALL_SOURCES.filter(s => !ordered.includes(s))] : ALL_SOURCES;
})();
const POLL_MS = 4000;

let stop = false;
process.on('SIGINT', () => { stop = true; });
process.on('SIGTERM', () => { stop = true; });

function heartbeat(extra = {}) {
  try {
    writeFileSync(RUNNER_FILE, JSON.stringify({ ts: now(), pid: process.pid, browserReady: browserReady(), ...extra }));
  } catch { /* ignore */ }
}

function loadCooldowns() {
  try {
    const raw = JSON.parse(readFileSync(join(DATA_DIR, 'cooldowns.json'), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}
function saveCooldowns(cd) {
  try { writeFileSync(join(DATA_DIR, 'cooldowns.json'), JSON.stringify(cd)); } catch { /* ignore */ }
}
// Single shared cooldown map for the whole runner process: concurrent workers
// reserve a source here before awaiting the adapter so they never race.
const cdCache = loadCooldowns();

function setReq(id, patch) {
  const keys = Object.keys(patch);
  const sql = 'UPDATE requests SET ' + keys.map(k => `${k} = ?`).join(', ') + ' WHERE id = ?';
  db.prepare(sql).run(...keys.map(k => patch[k]), id);
}

// Keep targets.followers in sync with the live TikTok profile so the dashboard
// stops showing 0 for accounts that already have followers.
const followerFetchedAt = new Map();
async function refreshFollowers(username) {
  const key = String(username || '').toLowerCase();
  if (!key) return null;
  const last = followerFetchedAt.get(key) || 0;
  if (Date.now() - last < 40000) return null;
  followerFetchedAt.set(key, Date.now());
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    const res = await fetch('https://www.tiktok.com/@' + encodeURIComponent(key), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const html = await res.text();
    const m = html.match(/"followerCount":(\d+)/);
    if (!m) return null;
    const count = Number(m[1]);
    if (!Number.isFinite(count)) return null;
    db.prepare('UPDATE targets SET followers = ? WHERE username = ?').run(count, key);
    return count;
  } catch {
    return null;
  }
}
async function refreshAllTargets() {
  try {
    const rows = db.prepare('SELECT username FROM targets WHERE stopped = 0').all();
    if (rows.length) await Promise.all(rows.map(r => refreshFollowers(r.username)));
  } catch { /* ignore */ }
}

function cooldownKey(source, row) {
  return `${source}:${row.kind}:${String(row.value).toLowerCase()}`;
}
function earliestAvailable(cooldowns, row) {
  const nowMs = Date.now();
  let soonest = Infinity;
  for (const s of SOURCES) {
    const until = Number(cooldowns[cooldownKey(s, row)]) || 0;
    if (until <= nowMs) return nowMs;
    if (until < soonest) soonest = until;
  }
  return soonest === Infinity ? nowMs : soonest;
}
// Update a waiting request's countdown note at most once per minute so the UI
// stays honest without hammering SQLite every poll tick.
const waitNotes = new Map();
function refreshWaitNote(row, cooldowns) {
  const until = earliestAvailable(cooldowns, row);
  if (until <= Date.now()) { waitNotes.delete(row.id); return; }
  const waitMin = Math.max(1, Math.ceil((until - Date.now()) / 60000));
  if (waitNotes.get(row.id) === waitMin) return;
  waitNotes.set(row.id, waitMin);
  setReq(row.id, { note: `Đang chờ nguồn (~${waitMin} phút)`, updated_at: now() });
}

function pickTarget(value, kind) {
  if (kind !== 'followers') return null;
  const key = String(value || '').toLowerCase();
  const row = db.prepare('SELECT * FROM targets WHERE username = ? AND stopped = 0').get(key);
  if (row) return row;
  // Auto-register every requested handle as a target so overview shows it.
  try {
    db.prepare('INSERT INTO targets(username, user_id, followers, cap, stopped, state, created_at) VALUES(?,?,0,NULL,0,?,?)')
      .run(key, '', '{}', now());
  } catch { /* already exists or race */ }
  return db.prepare('SELECT * FROM targets WHERE username = ? AND stopped = 0').get(key);
}

function bumpTargetState(username, source, patch) {
  const row = db.prepare('SELECT state FROM targets WHERE username = ?').get(username);
  if (!row) return;
  let state = {};
  try { state = JSON.parse(row.state || '{}') || {}; } catch { state = {}; }
  state.sources = state.sources || {};
  state.sources[source] = { ...(state.sources[source] || {}), ...patch };
  db.prepare('UPDATE targets SET state = ? WHERE username = ?').run(JSON.stringify(state), username);
}

// A source failure (maintenance, Turnstile timeout, rate limit) is site-wide, not
// per account: mirror it to every active target so no pill claims "sẵn sàng"
// while the source is actually cooling down.
function bumpAllTargetStates(source, patch) {
  const rows = db.prepare('SELECT username, state FROM targets WHERE stopped = 0').all();
  for (const row of rows) {
    let state = {};
    try { state = JSON.parse(row.state || '{}') || {}; } catch { state = {}; }
    state.sources = state.sources || {};
    state.sources[source] = { ...(state.sources[source] || {}), ...patch };
    db.prepare('UPDATE targets SET state = ? WHERE username = ?').run(JSON.stringify(state), row.username);
  }
}

async function processRequest(row) {
  const cooldowns = cdCache;
  setReq(row.id, { status: 'running', updated_at: now(), note: 'Đang gửi buff' });
  addLog('buff', `Runner bắt đầu ${row.kind === 'video' ? 'video' : '@' + row.value} · ${row.units} lượt`, row.owner);

  let unitsDone = Number(row.units_done) || 0;
  let amount = Number(row.amount) || 0;
  let lastNote = '';
  let lastSource = '';

  for (let u = unitsDone; u < row.units && !stop; u++) {
    let submitted = false;
    for (const source of SOURCES) {
      if (stop) break;
      const cdKey = `${source}:${row.kind}:${String(row.value).toLowerCase()}`;
      const until = Number(cooldowns[cdKey]) || 0;
      if (until > Date.now()) continue;

      // Reserve the source for this attempt (3 min) so a parallel worker does
      // not fire the same source for the same target while we wait.
      cooldowns[cdKey] = Date.now() + 3 * 60 * 1000;
      saveCooldowns(cooldowns);
      const res = await runSource(source, { kind: row.kind, value: row.value });
      lastSource = source;
      lastNote = res.note || '';
      if (res.ok) {
        submitted = true;
        unitsDone = u + 1;
        amount += Number(res.amount) || 0;
        // A source accepted the submission: enforce its own next_at window so the
        // next unit/request picks a different source instead of hammering this one.
        const retrySec = Number(res.retryIn) > 0 ? Number(res.retryIn) : 15 * 60;
        cooldowns[cdKey] = Date.now() + retrySec * 1000;
        saveCooldowns(cooldowns);
        setReq(row.id, { units_done: unitsDone, amount, source, note: res.note || 'Đã gửi', updated_at: now() });
        const gain = Number(res.amount) > 0 ? ` +${res.amount}` : '';
        addLog('ok', `${source}: ${row.kind === 'video' ? 'video' : '@' + row.value}${gain} (${unitsDone}/${row.units})`, row.owner);
        if (row.kind === 'followers') {
          bumpTargetState(String(row.value).toLowerCase(), source, {
            next_at: Math.floor(Date.now() / 1000) + retrySec,
            last_amount: Number(res.amount) || 0,
          });
        }
        // A source accepted one submission; move to next unit which may pick another source.
        break;
      }
      const failSec = Number(res.retryIn) > 0 ? Number(res.retryIn) : 10 * 60;
      const failMs = failSec * 1000;
      cooldowns[cdKey] = Date.now() + failMs;
      saveCooldowns(cooldowns);
      if (row.kind === 'followers') {
        // Mirror the failure window onto every active target so the UI pill shows
        // the countdown instead of claiming the source is ready.
        bumpAllTargetStates(source, {
          next_at: Math.floor(Date.now() / 1000) + failSec,
        });
      }
      if (res.retryIn) {
        addLog('warn', `${source}: chờ ${Math.round(res.retryIn / 60)} phút cho @${row.value}`, row.owner);
      } else {
        // Fail without an explicit retry window: back off this source anyway so
        // the runner cannot spin on the same dead adapter every 4 seconds.
        addLog('warn', `${source}: ${res.note || 'lỗi'} (tạm nghỉ 10 phút)`, row.owner);
      }
    }
    if (!submitted) {
      // No source accepted this unit right now. Sources cool down per IP: keep the
      // request pending so the runner submits it as soon as the earliest window opens.
      const until = earliestAvailable(cooldowns, row);
      const waitMin = Math.max(1, Math.ceil((until - Date.now()) / 60000));
      setReq(row.id, { status: 'pending', units_done: unitsDone, amount, source: lastSource, note: `Đang chờ nguồn (~${waitMin} phút)`, updated_at: now(), done_at: null });
      addLog('info', `Chờ nguồn cho @${row.value} (~${waitMin} phút)`, row.owner);
      return;
    }
  }

  if (unitsDone >= row.units) {
    setReq(row.id, { status: 'done', units_done: unitsDone, amount, source: lastSource, note: lastNote || 'Hoàn tất', updated_at: now(), done_at: now() });
    addLog('ok', `Xong ${row.kind === 'video' ? 'video' : '@' + row.value} · ${unitsDone}/${row.units} lượt${amount ? ` (+${amount})` : ''}`, row.owner);
  } else {
    setReq(row.id, { status: 'pending', units_done: unitsDone, amount, source: lastSource, note: 'Tạm dừng, tiếp tục sau', updated_at: now() });
  }
}

// Auto-buff: whenever an active target has no queued request and at least one
// source is off cooldown, queue one unit so followers keep arriving without
// anyone pressing the button. TTFL_AUTO=0 turns it off.
const AUTO_BUFF = process.env.TTFL_AUTO !== '0';
function autoQueueTargets() {
  if (!AUTO_BUFF) return;
  const nowMs = Date.now();
  const cooldowns = loadCooldowns();
  const targets = db.prepare('SELECT username FROM targets WHERE stopped = 0 ORDER BY created_at ASC').all();
  for (const t of targets) {
    const username = String(t.username || '').toLowerCase();
    if (!username) continue;
    const busy = db.prepare("SELECT 1 FROM requests WHERE value = ? AND status IN ('pending','running') LIMIT 1").get(username);
    if (busy) continue;
    const row = { kind: 'followers', value: username };
    if (earliestAvailable(cooldowns, row) > Date.now()) continue;
    const id = String(Date.now()) + String(Math.floor(Math.random() * 900) + 100);
    const tNow = now();
    try {
      db.prepare(`INSERT INTO requests(id, owner, kind, value, units, units_done, status, charged, amount, source, note, created_at, updated_at, done_at)
        VALUES(?,?,?,?,1,0,'pending',0,0,'','Tự động buff (nguồn rảnh)',?,?,NULL)`)
        .run(id, 'auto', 'followers', username, tNow, tNow);
      addLog('buff', `Tự động buff @${username} · nguồn rảnh`, 'auto');
    } catch { /* race */ }
  }
}

// Two requests can run at the same time (separate browser contexts, sources
// reserved in cdCache). TTFL_CONCURRENCY overrides, clamped 1..4.
const MAX_JOBS = Math.max(1, Math.min(4, Number(process.env.TTFL_CONCURRENCY || 2) || 2));
const runningJobs = new Map();

async function loop() {
  // Requests left in 'running' from a crashed worker go back to the queue.
  try {
    const stale = db.prepare("UPDATE requests SET status = 'pending', note = 'Runner khởi động lại, tiếp tục' WHERE status = 'running'").run();
    if (stale.changes) addLog('info', `Runner: trả ${stale.changes} yêu cầu dở dang về hàng chờ`);
  } catch { /* schema not ready yet */ }
  // Start browser eagerly so overview shows solver ready.
  try { await startBrowser(); addLog('info', 'Runner: Chromium sẵn sàng'); }
  catch (e) { addLog('err', 'Runner: không mở được Chromium — ' + (e && e.message ? e.message : e)); }
  await refreshAllTargets();

  while (!stop) {
    if (existsSync(RESTART_FILE)) {
      try { unlinkSync(RESTART_FILE); } catch { /* ignore */ }
      addLog('info', 'Runner: nhận cờ restart, khởi động lại');
      break;
    }
    heartbeat();
    await refreshAllTargets();
    try {
      autoQueueTargets();
      // Do not let one waiting request block the queue: scan pending rows
      // oldest-first and start up to MAX_JOBS ready requests concurrently.
      const pending = db.prepare("SELECT * FROM requests WHERE status = 'pending' ORDER BY created_at ASC, rowid ASC").all()
        .filter(r => !runningJobs.has(r.id));
      const nowMs = Date.now();
      let started = 0;
      for (const row of pending) {
        if (runningJobs.size + started >= MAX_JOBS) break;
        if (earliestAvailable(cdCache, row) > nowMs) continue;
        if (row.kind === 'followers') pickTarget(row.value, row.kind);
        started++;
        const job = processRequest(row)
          .catch(e => addLog('err', 'Runner: ' + (e && e.message ? e.message : String(e)), ''))
          .finally(() => runningJobs.delete(row.id));
        runningJobs.set(row.id, job);
      }
      if (started === 0) {
        for (const row of pending) {
          if (row.kind === 'followers') pickTarget(row.value, row.kind);
          refreshWaitNote(row, cdCache);
        }
      }
      if (runningJobs.size) await Promise.race([...runningJobs.values(), new Promise(r => setTimeout(r, POLL_MS))]);
    } catch (e) {
      addLog('err', 'Runner: ' + (e && e.message ? e.message : String(e)), '');
    }
    heartbeat();
    await new Promise(r => setTimeout(r, POLL_MS));
  }
  heartbeat();
  await stopBrowser();
}

addLog('info', 'Runner worker khởi động (pid ' + process.pid + ')');
loop().then(() => {
  addLog('info', 'Runner worker dừng');
  process.exit(0);
}).catch((e) => {
  addLog('err', 'Runner worker lỗi: ' + (e && e.message ? e.message : e));
  process.exit(1);
});
