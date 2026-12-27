// sources.mjs — browser-driven submitters for the four community buff sites.
// Each adapter opens an isolated browser context, drives the public free-tool form,
// and reports { ok, amount, note, retryIn }.
import { existsSync } from 'node:fs';

const DEFAULT_EXECUTABLES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);

let chromium = null;
let browser = null;
let browserError = '';

export function browserReady() { return !!browser; }
export function browserLastError() { return browserError; }

async function loadPlaywright() {
  if (chromium) return chromium;
  try {
    const pw = await import('playwright-core');
    chromium = pw.chromium;
    return chromium;
  } catch (e) {
    try {
      const pw = await import('playwright');
      chromium = pw.chromium;
      return chromium;
    } catch {
      browserError = 'playwright chưa cài (npm install)';
      return null;
    }
  }
}

function executablePath() {
  try {
    const auto = chromium && chromium.executablePath && chromium.executablePath();
    if (auto && existsSync(auto)) return auto;
  } catch { /* ignore */ }
  for (const p of DEFAULT_EXECUTABLES) if (existsSync(p)) return p;
  return undefined;
}

export async function startBrowser() {
  if (browser) return browser;
  const pw = await loadPlaywright();
  if (!pw) throw new Error(browserError || 'playwright unavailable');
  const exe = executablePath();
  // Headless by default (no Chrome window popping up on the owner's PC).
  // Set TTFL_HEADLESS=0 only when running under Xvfb for Turnstile.
  const headless = process.env.TTFL_HEADLESS !== '0';
  browser = await pw.launch({
    executablePath: exe,
    headless,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage', '--lang=en-US'],
    ignoreDefaultArgs: ['--enable-automation'],
  });
  browser.on('disconnected', () => { browser = null; });
  browserError = '';
  return browser;
}

export async function ensureBrowser() {
  if (browser && browser.isConnected()) return browser;
  browser = null;
  return startBrowser();
}

export async function stopBrowser() {
  try { if (browser) await browser.close(); } catch { /* ignore */ }
  browser = null;
}

async function newPage() {
  const b = await ensureBrowser();
  const ctx = await b.newContext({
    viewport: { width: 1366, height: 860 },
    locale: 'en-US',
    timezoneId: 'Asia/Ho_Chi_Minh',
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(30000);
  return { ctx, page };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function normalizeUsername(raw) {
  return String(raw || '').trim().replace(/^@/, '').replace(/^https?:\/\/(www\.|m\.)?tiktok\.com\/@?/i, '').split(/[/?#]/)[0];
}

// ---------- Astro clone adapter: TikFollowers + TikFames ----------
// Direct API path, same calls the page's own module makes but without the
// 35-40s fake lookup animation and the preview step:
//   GET  /api/token?scope=tools      -> {token} + header X-Human-Check (Turnstile sitekey)
//   Turnstile(sitekey)               -> answer token
//   POST /api/search/accounts        {input,cursor,count,tool}  [X-Request-Token, X-Human-Check]
//   POST /api/process                {type,username,user_id,...} [X-Request-Token, X-Human-Check]
const ASTRO_ORIGINS = {
  tikfollowers: 'https://tikfollowers.com',
  tikfames: 'https://tikfames.com',
};
const ASTRO_URLS = {
  tikfollowers: 'https://tikfollowers.com/free-tiktok-followers',
  tikfames: 'https://tikfames.com/free-tiktok-fans',
};

// Render an explicit Turnstile widget, wait for its token and â€” when the IP is
// flagged (cloud/datacenter runners) and Cloudflare shows the interactive
// checkbox â€” click it with real mouse events like a person would.
async function solveTurnstile(page, sitekey) {
  await page.evaluate(({ sitekey }) => {
    window.__ttfl = { token: null, error: null };
    const old = document.getElementById('__ttfl_ts');
    if (old) old.remove();
    const el = document.createElement('div');
    el.id = '__ttfl_ts';
    el.style.cssText = 'position:fixed;right:24px;bottom:24px;z-index:2147483647;';
    document.body.appendChild(el);
    const start = () => {
      try {
        window.turnstile.render(el, {
          sitekey,
          action: 'api',
          callback: (tok) => { window.__ttfl.token = tok; },
          'error-callback': (e) => { window.__ttfl.error = 'error ' + e; },
          'timeout-callback': () => { window.__ttfl.error = 'timeout-cb'; },
        });
      } catch (e) { window.__ttfl.error = String(e && e.message || e); }
    };
    if (window.turnstile) { start(); return; }
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.onload = start;
    s.onerror = () => { window.__ttfl.error = 'turnstile script failed'; };
    document.head.appendChild(s);
  }, { sitekey });

  const started = Date.now();
  let clicks = 0;
  while (Date.now() - started < 32000) {
    await sleep(700);
    const st = await page.evaluate(() => ({ token: window.__ttfl && window.__ttfl.token, error: window.__ttfl && window.__ttfl.error }))
      .catch(() => ({ token: null, error: null }));
    if (st.token) return { ok: true, token: st.token };
    if (st.error) return { ok: false, error: st.error };
    const elapsed = Date.now() - started;
    if (elapsed > 4500 && elapsed < 28000 && clicks < 6 && Math.floor((elapsed - 4500) / 4200) >= clicks) {
      const box = await page.evaluate(() => {
        const host = document.getElementById('__ttfl_ts');
        const f = host && host.querySelector('iframe');
        if (!f) return null;
        const r = f.getBoundingClientRect();
        if (!r.width || !r.height) return null;
        // The Turnstile checkbox sits near the left edge of the widget.
        const scale = r.width / 300;
        return { x: r.left + Math.max(18, 30 * scale), y: r.top + r.height / 2 };
      }).catch(() => null);
      if (box) {
        await page.mouse.move(box.x - 50 + Math.random() * 100, box.y - 25 + Math.random() * 50).catch(() => {});
        await sleep(250);
        await page.mouse.click(box.x, box.y).catch(() => {});
        clicks++;
      }
    }
  }
  return { ok: false, error: 'turnstile timeout' };
}

async function getTurnstileAnswer(page, sitekey) {
  let last = { ok: false, error: 'turnstile failed' };
  for (let attempt = 0; attempt < 3; attempt++) {
    last = await solveTurnstile(page, sitekey);
    if (last.ok) return last;
    if (last.error === 'turnstile timeout' || /timeout|error/i.test(String(last.error))) {
      // A fresh widget occasionally resolves where the previous one stalled.
      await sleep(1200);
      continue;
    }
    break;
  }
  return last;
}

// ---------- Astro clone adapter: TikFollowers + TikFames ----------
// Direct API path, same calls the page's own module makes but without the
// 35-40s fake lookup animation and the preview step:
//   GET  /api/token?scope=tools      -> {token} + header X-Human-Check (Turnstile sitekey)
//   Turnstile(sitekey)               -> answer token
//   POST /api/search/accounts        {input,cursor,count,tool}  [X-Request-Token, X-Human-Check]
//   POST /api/process                {type,username,user_id,...} [X-Request-Token, X-Human-Check]
async function runAstroDirect(source, target) {
  const { ctx, page } = await newPage();
  try {
    await page.bringToFront();
    await page.goto(ASTRO_URLS[source], { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(1500);

    const tokRes = await page.evaluate(async () => {
      try {
        const tr = await fetch('/api/token?scope=tools', { credentials: 'same-origin', cache: 'no-store' });
        const text = await tr.text();
        let j = {};
        try { j = JSON.parse(text); } catch { /* ignore */ }
        return { ok: tr.ok, status: tr.status, token: j.token || '', sitekey: tr.headers.get('X-Human-Check') || '', body: text.slice(0, 200) };
      } catch (e) {
        return { ok: false, status: 0, token: '', sitekey: '', body: String(e && e.message || e) };
      }
    });
    if (!tokRes.ok) return { ok: false, note: `${source} [token ${tokRes.status}]: ${tokRes.body}` };
    if (!tokRes.token) return { ok: false, note: `${source} [token]: no token` };

    const requestToken = tokRes.token;
    const sitekey = tokRes.sitekey;
    let answer = await getTurnstileAnswer(page, sitekey);
    if (!answer.ok) return { ok: false, note: `${source} [turnstile]: ${answer.error}` };

    const search = await page.evaluate(async ({ requestToken, human, target }) => {
      try {
        const r = await fetch('/api/search/accounts', {
          method: 'POST', credentials: 'same-origin',
          headers: {
            'content-type': 'application/json',
            'x-requested-with': 'XMLHttpRequest',
            'X-Request-Token': requestToken,
            'X-Human-Check': human,
          },
          body: JSON.stringify({ input: target, cursor: 0, count: 20, tool: 'followers' }),
        });
        return { status: r.status, text: await r.text(), humanAgain: r.headers.get('X-Human-Again') || '' };
      } catch (e) {
        return { status: 0, text: String(e && e.message || e), humanAgain: '' };
      }
    }, { requestToken, human: answer.token, target });
    if (search.status < 200 || search.status >= 300) {
      if (search.status === 429) {
        const retryIn = 900;
        return { ok: false, retryIn, note: `${source}: cooldown ${Math.round(retryIn / 60)} phĂºt` };
      }
      return { ok: false, note: `${source} [search ${search.status}]: ${String(search.text).slice(0, 140)}` };
    }
    let sj = null;
    try { sj = JSON.parse(search.text); } catch { /* ignore */ }
    const accounts = (sj && sj.accounts) || [];
    const acc = accounts.find(a => String(a.username || '').toLowerCase() === target.toLowerCase());
    if (!acc) return { ok: false, note: `${source} [search]: account not in results: ${accounts.slice(0, 3).map(a => a.username).join(',')}` };
    if (acc.privateAccount === true) return { ok: false, note: `${source}: private account` };

    // Turnstile answers are single-use unless the server says X-Human-Again.
    if (!search.humanAgain) {
      answer = await getTurnstileAnswer(page, sitekey);
      if (!answer.ok) return { ok: false, note: `${source} [turnstile2]: ${answer.error}` };
    }

    // The site's own member UI offers 15/30/50 per request; the API honours an
    // explicit amount even for anonymous sessions, so ask for the max package.
    const buffAmount = Math.max(1, Math.min(50, Number(process.env.TTFL_BUFF_AMOUNT || 50) || 50));
    const payload = { type: 'followers', username: String(acc.username), user_id: String(acc.user_id || ''), amount: buffAmount };
    const proc = await page.evaluate(async ({ requestToken, human, payload }) => {
      try {
        const r = await fetch('/api/process', {
          method: 'POST', credentials: 'same-origin',
          headers: {
            'content-type': 'application/json',
            'x-requested-with': 'XMLHttpRequest',
            'X-Request-Token': requestToken,
            'X-Human-Check': human,
          },
          body: JSON.stringify(payload),
        });
        return { status: r.status, text: await r.text() };
      } catch (e) {
        return { status: 0, text: String(e && e.message || e) };
      }
    }, { requestToken, human: answer.token, payload });
    let pj = null;
    try { pj = JSON.parse(proc.text); } catch { /* ignore */ }
    if (proc.status >= 200 && proc.status < 300) {
      if (pj && (pj.code === 'cooldown' || pj.retry_at || pj.retry_in)) {
        const retryIn = Number(pj.retry_in) || 900;
        return { ok: false, retryIn, note: `${source}: cooldown ${Math.round(retryIn / 60)} phĂºt` };
      }
      const d = pj || {};
      const dv = d.delivery || {};
      const amount = Number(dv.amount ?? d.amount ?? d.delivered ?? d.quantity ?? d.count ?? 0) || 0;
      let retryIn = 15 * 60;
      if (d.next_at) {
        const ms = new Date(d.next_at).getTime() - Date.now();
        if (Number.isFinite(ms) && ms > 0) retryIn = Math.ceil(ms / 1000);
      } else if (Number(d.cooldown_minutes) > 0) {
        retryIn = Math.ceil(Number(d.cooldown_minutes) * 60);
      }
      return { ok: true, amount, retryIn, note: `${source}: success${amount ? ' +' + amount : ''}` };
    }
    if (proc.status === 429) {
      const retryIn = Number((pj && pj.retry_in) || 0) || 900;
      return { ok: false, retryIn, note: `${source}: cooldown ${Math.round(retryIn / 60)} phĂºt` };
    }
    const pbody = typeof proc.text === 'string' ? proc.text : JSON.stringify(pj || {});
    return { ok: false, note: `${source} [process ${proc.status}]: ${String(pbody).slice(0, 140)}` };
  } catch (e) {
    return { ok: false, note: `${source}: ${String(e && e.message ? e.message : e).slice(0, 140)}` };
  } finally {
    try { await ctx.close(); } catch { /* ignore */ }
  }
}

async function runAstro(source, job) {
  const target = normalizeUsername(job.value);
  if (job.kind !== 'video') return runAstroDirect(source, target);
  const { ctx, page } = await newPage();
  try {
    const kind = 'video';
    const url = source === 'tikfollowers' ? 'https://tikfollowers.com/free-tiktok-video-likes' : 'https://tikfames.com/free-tiktok-likes';
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(5000);

    let processResult = null;
    let searchRequested = 0;
    const processRe = /\/api\/process(?:\?|$)/;
    const onResponse = async (r) => {
      if (!processRe.test(r.url())) return;
      let data = null;
      try { data = await r.json(); } catch { /* ignore */ }
      processResult = { status: r.status(), data };
    };
    page.on('response', onResponse);
    page.on('request', (r) => {
      if (/\/api\/search\/accounts(?:\?|$)/.test(r.url())) searchRequested++;
    });
    // Turnstile silently resolves a few seconds after load; clicking search before the
    // token exists is a no-op. Click, and re-click if the search request never fires.
    const clickSearch = async () => {
      await page.evaluate(() => { const b = document.getElementById('searchBtnEl'); if (b) b.click(); });
      for (let i = 0; i < 15; i++) {
        await sleep(1000);
        if (searchRequested > 0) return true;
      }
      return searchRequested > 0;
    };

    if (kind === 'video') {
      // Video tools: paste link, search, then press start on the preview card.
      const input = page.locator('#inputFieldEl');
      await input.fill(String(job.value).trim());
      for (let attempt = 0; attempt < 4 && searchRequested === 0; attempt++) {
        if (await clickSearch()) break;
        await sleep(3000);
      }
      let found = false;
      for (let i = 0; i < 80; i++) {
        await sleep(1000);
        const hasStart = await page.locator('#userInfoSectionEl [data-start]').count().catch(() => 0);
        if (hasStart > 0) { found = true; break; }
        const txt = await page.locator('body').innerText().catch(() => '');
        if (/private|not found|could not|couldn't/i.test(txt) && i > 10) break;
      }
      if (!found) return { ok: false, note: `${source}: không tìm thấy video` };
      await page.evaluate(() => { const b = document.querySelector('#userInfoSectionEl [data-start]'); if (b) b.click(); });
    } else {
      const input = page.locator('#inputFieldEl');
      await input.fill(target);
      for (let attempt = 0; attempt < 4 && searchRequested === 0; attempt++) {
        if (await clickSearch()) break;
        await sleep(5000);
      }
      let picked = false;
      let direct = false;
      for (let i = 0; i < 140; i++) {
        await sleep(1000);
        const users = await page.locator('#accountPickerEl .ap-user').count().catch(() => 0);
        if (users > 0) {
          picked = await page.evaluate((t) => {
            const items = [...document.querySelectorAll('#accountPickerEl button.ap-item')];
            const hit = items.find(b => (b.querySelector('.ap-user')?.textContent || '').trim().toLowerCase() === '@' + t.toLowerCase());
            if (hit) { hit.click(); return true; }
            return false;
          }, target);
          break;
        }
        const startCount = await page.locator('#userInfoSectionEl [data-start]').count().catch(() => 0);
        if (startCount > 0) { direct = true; picked = true; break; }
        const bodyTxt = await page.locator('body').innerText().catch(() => '');
        if (i > 8 && /private account|not found|no account/i.test(bodyTxt)) break;
      }
      if (!picked) return { ok: false, note: `${source}: không tìm thấy @${target}` };
      if (!direct) {
        let hasStart = false;
        for (let i = 0; i < 90; i++) {
          await sleep(1000);
          hasStart = await page.locator('#userInfoSectionEl [data-start]').count().then(n => n > 0).catch(() => false);
          if (hasStart) break;
        }
        if (!hasStart) return { ok: false, note: `${source}: không mở được preview @${target}` };
      }
      await page.evaluate(() => { const b = document.querySelector('#userInfoSectionEl [data-start]'); if (b) b.click(); });
    }

    for (let i = 0; i < 110; i++) {
      await sleep(1000);
      if (processResult) break;
    }
    if (!processResult) return { ok: false, note: `${source}: không có phản hồi xử lý` };
    const { status, data } = processResult;
    if (status === 200 && data && (data.status === 'success' || data.ok === true)) {
      const amount = Number(data.amount ?? data.delivered ?? data.quantity ?? data.count ?? 0) || 0;
      return { ok: true, amount, note: `${source}: ${data.status || 'success'}${amount ? ' +' + amount : ''}` };
    }
    if (data && (data.code === 'cooldown' || data.retry_at || data.retry_in)) {
      const retryIn = Number(data.retry_in) || 900;
      return { ok: false, retryIn, note: `${source}: cooldown ${Math.round(retryIn / 60)} phút` };
    }
    const msg = (data && (data.message || data.error || data.code)) || `HTTP ${status}`;
    return { ok: false, note: `${source}: ${String(msg).slice(0, 120)}` };
  } catch (e) {
    return { ok: false, note: `${source}: ${String(e && e.message ? e.message : e).slice(0, 140)}` };
  } finally {
    try { await ctx.close(); } catch { /* ignore */ }
  }
}

// ---------- LeoFame adapter ----------
async function runLeofame(job) {
  const { ctx, page } = await newPage();
  try {
    const target = normalizeUsername(job.value);
    const url = job.kind === 'video' ? 'https://leofame.com/free-tiktok-likes' : 'https://leofame.com/free-tiktok-followers';
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(4000);
    const btn = page.locator('#checkout-continue');
    if (!(await btn.count())) return { ok: false, note: 'leofame: không có form' };
    const disabled = await btn.isDisabled().catch(() => true);
    const label = (await btn.innerText().catch(() => '')).trim();
    if (disabled || /maintenance/i.test(label)) return { ok: false, note: 'leofame: công cụ đang bảo trì' };
    const tz = await page.evaluate(() => { try { return typeof getTimeZone === 'function' ? getTimeZone() : 'empty'; } catch { return 'empty'; } });
    await page.fill('#free_link', target);
    await page.evaluate((z) => {
      const el = document.querySelector('#free-form input[name="timezone_offset"]');
      if (el) el.value = z || 'empty';
    }, tz);
    let apiResult = null;
    page.on('response', async (r) => {
      if (/free-tiktok-(followers|likes)(\?.*)?$|\?api=1/.test(r.url()) && r.request().method() === 'POST') {
        try { apiResult = { status: r.status(), data: await r.json() }; } catch { apiResult = { status: r.status(), data: null }; }
      }
    });
    await page.evaluate(() => document.getElementById('checkout-continue').click());
    for (let i = 0; i < 75; i++) {
      await sleep(1000);
      if (apiResult) break;
      const bodyTxt = await page.locator('body').innerText().catch(() => '');
      if (/error|invalid|maintenance/i.test(bodyTxt) && i > 15) break;
    }
    if (!apiResult) return { ok: false, note: 'leofame: không có phản hồi' };
    if (apiResult.data && apiResult.data.success) {
      const m = String(apiResult.data.success).match(/\d+/);
      return { ok: true, amount: m ? parseInt(m[0], 10) : 0, note: 'leofame: ' + String(apiResult.data.success).slice(0, 100) };
    }
    const err = apiResult.data && apiResult.data.error ? apiResult.data.error : 'HTTP ' + apiResult.status;
    return { ok: false, note: 'leofame: ' + String(err).slice(0, 120) };
  } catch (e) {
    return { ok: false, note: 'leofame: ' + String(e && e.message ? e.message : e).slice(0, 140) };
  } finally {
    try { await ctx.close(); } catch { /* ignore */ }
  }
}

// ---------- FameViso adapter ----------
// Flow (from theme script): initial_request -> proceed | tasks | wait | error.
// proceed -> 25s countdown -> final_submit. tasks -> open/start each task, wait,
// complete -> countdown -> final_submit. Only a status:"success" that is not the
// empty {data:[]} ack counts as delivered.
async function runFameviso(job) {
  const { ctx, page } = await newPage();
  try {
    if (job.kind === 'video') return { ok: false, note: 'fameviso: chỉ hỗ trợ followers' };
    const target = normalizeUsername(job.value);
    await page.goto('https://fameviso.com/free-tiktok-followers/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(3000);
    if (!(await page.locator('#photoLink').count())) return { ok: false, note: 'fameviso: không có form' };

    const responses = [];
    page.on('response', async (r) => {
      if (/submitForm\.php/.test(r.url()) && r.request().method() === 'POST') {
        let data = null;
        try { data = await r.json(); } catch { /* ignore */ }
        responses.push({ status: r.status(), data });
      }
    });

    const submitAndGetInitial = async () => {
      await page.fill('#photoLink', target);
      // Token is injected by the Turnstile widget; submitting without it = TURNSTILE_EMPTY.
      let hasToken = false;
      for (let i = 0; i < 30; i++) {
        hasToken = await page.evaluate(() => !!(document.querySelector('input[name="cf-turnstile-response"]')?.value));
        if (hasToken) break;
        const ifr = await page.evaluate(() => [...document.querySelectorAll('iframe')].some(f => /challenges\.cloudflare\.com|turnstile/i.test(f.src || '')));
        if (ifr) {
          // Managed challenge: nudge the checkbox if rendered.
          try { await page.locator('iframe[src*="challenges.cloudflare.com"]').first().click({ timeout: 1500 }); } catch { /* invisible mode */ }
        }
        await sleep(1000);
      }
      if (!hasToken) return { noToken: true };
      const before = responses.length;
      await page.evaluate(() => document.querySelector('#free-views-form button[type="submit"]').click());
      for (let i = 0; i < 35; i++) {
        await sleep(1000);
        if (responses.length > before) return { initial: responses[responses.length - 1] };
      }
      return { noResponse: true };
    };

    let init = await submitAndGetInitial();
    let tries = 0;
    while (init.noToken && tries < 2) {
      tries++;
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
      await sleep(4000);
      init = await submitAndGetInitial();
    }
    if (init.noToken) return { ok: false, note: 'fameviso: Turnstile chưa cấp token' };
    if (init.noResponse) return { ok: false, note: 'fameviso: không có phản hồi' };

    // Initial request may first return the prologue ack {status:success,data:[]} —
    // find the real decision (status: proceed/tasks/wait/error).
    let decision = null;
    for (let i = 0; i < 12 && !decision; i++) {
      decision = responses.find(r => r.data && ['proceed', 'tasks', 'wait', 'error'].includes(r.data.status));
      if (!decision) await sleep(1000);
    }
    if (!decision) {
      const d = init.initial && init.initial.data;
      return { ok: false, note: 'fameviso: phản hồi lạ ' + JSON.stringify(d).slice(0, 120) };
    }
    const dd = decision.data;
    if (dd.status === 'wait') {
      const rem = Number(dd.remainingTime || dd.remaining_time || dd.remaining_time_seconds || 0) || 3600;
      return { ok: false, retryIn: rem, note: 'fameviso: chờ ' + Math.round(rem / 60) + ' phút' };
    }
    if (dd.status === 'error') {
      return { ok: false, note: 'fameviso: ' + String(dd.error_code || dd.message || dd.error || 'error').slice(0, 120) };
    }

    if (dd.status === 'tasks') {
      const tasks = (dd.tasks || []).slice(0, Math.max(1, Number(dd.max_tasks_before_start) || 2));
      const waitSec = Math.min(120, Math.max(5, Number(dd.wait_seconds) || 15));
      for (const task of tasks) {
        const id = String(task.id);
        await page.evaluate((tid) => { const a = document.querySelector(`[data-open-task="${tid}"]`); if (a) a.click(); }, id);
        // Wait for the complete button to enable (local countdown).
        let ready = false;
        for (let i = 0; i < waitSec + 25; i++) {
          await sleep(1000);
          ready = await page.evaluate((tid) => { const b = document.querySelector(`[data-complete-task="${tid}"]`); return !!(b && !b.disabled); }, id);
          if (ready) break;
        }
        if (!ready) return { ok: false, note: 'fameviso: task ' + id + ' không sẵn sàng' };
        await page.evaluate((tid) => { const b = document.querySelector(`[data-complete-task="${tid}"]`); if (b) b.click(); }, id);
        let completed = false;
        for (let i = 0; i < 25; i++) {
          await sleep(1000);
          completed = responses.some(r => r.data && r.data.status === 'task_completed');
          if (completed) break;
          const waitTask = responses.some(r => r.data && r.data.status === 'wait_task');
          if (waitTask) {
            // Server wants more seconds on this task: wait and press again.
            await sleep(5000);
            await page.evaluate((tid) => { const b = document.querySelector(`[data-complete-task="${tid}"]`); if (b && !b.disabled) b.click(); }, id);
          }
        }
        if (!completed) return { ok: false, note: 'fameviso: task ' + id + ' chưa được xác nhận' };
      }
    }

    // Wait for the final_submit answer: success with a real message, or error.
    for (let i = 0; i < 90; i++) {
      await sleep(1000);
      const err = responses.find(r => r.data && r.data.status === 'error');
      if (err) return { ok: false, note: 'fameviso: ' + String(err.data.error_code || err.data.message || 'error').slice(0, 120) };
      const okResp = responses.find(r => r.data && r.data.status === 'success' && r.data.message && !Array.isArray(r.data.data));
      if (okResp) {
        const amount = Number(okResp.data.amount ?? okResp.data.quantity ?? 0) || 0;
        return { ok: true, amount, note: 'fameviso: ' + String(okResp.data.message).slice(0, 100) };
      }
    }
    return { ok: false, note: 'fameviso: hết thời gian chờ xác nhận' };
  } catch (e) {
    return { ok: false, note: 'fameviso: ' + String(e && e.message ? e.message : e).slice(0, 140) };
  } finally {
    try { await ctx.close(); } catch { /* ignore */ }
  }
}

// ---------- Naizop adapter (direct JSON API, no browser) ----------
// The page UI forces signup, but the public endpoint accepts anonymous calls:
// POST https://rmaxsolutions.com:3000/api/freetools {username, serviceType, panelUser, userIp}.
async function runNaizop(job) {
  try {
    const target = normalizeUsername(job.value);
    if (job.kind !== 'followers') return { ok: false, note: 'naizop: chỉ hỗ trợ followers' };
    const res = await fetch('https://rmaxsolutions.com:3000/api/freetools', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Origin': 'https://naizop.com', 'Referer': 'https://naizop.com/free-tiktok-followers', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
      body: JSON.stringify({ username: target, serviceType: 'tkfollowers', panelUser: '', userIp: '2001:ac8:20:341:6f8e:6058:2ae1:8530' }),
      signal: AbortSignal.timeout(30000),
    });
    let data = null;
    try { data = await res.json(); } catch { /* non-json */ }
    if (res.status === 429 || (data && /limit|recently|already/i.test(String(data.error || '')))) {
      return { ok: false, retryIn: 12 * 60 * 60, note: 'naizop: ' + String((data && data.error) || 'cooldown') };
    }
    if (!res.ok || !data || !data.success) {
      return { ok: false, note: 'naizop: ' + String((data && data.error) || `http ${res.status}`).slice(0, 120) };
    }
    return { ok: true, amount: 10, retryIn: 12 * 60 * 60, note: `naizop: success (order ${data.data && data.data.order ? data.data.order : 'ok'})` };
  } catch (e) {
    return { ok: false, note: 'naizop: ' + String(e && e.message ? e.message : e).slice(0, 140) };
  }
}

export async function runSource(source, job) {
  if (source === 'tikfollowers' || source === 'tikfames') return runAstro(source, job);
  if (source === 'leofame') return runLeofame(job);
  if (source === 'fameviso') return runFameviso(job);
  if (source === 'naizop') return runNaizop(job);
  return { ok: false, note: `unknown source ${source}` };
}
