// lib/probe.js — temporary diagnostic: can serverless Chromium pass Turnstile & search?
'use strict';

const PROBE_FN = `async ({ target }) => {
  const t0 = performance.now();
  const out = { step: 'token', ms: 0 };
  try {
    const tr = await fetch('/api/token?scope=tools', { credentials: 'same-origin', cache: 'no-store' });
    if (!tr.ok) return { ok: false, step: 'token', status: tr.status, body: (await tr.text()).slice(0, 200) };
    const reqToken = (await tr.json()).token;
    const sitekey = tr.headers.get('X-Human-Check') || '';
    out.sitekey = sitekey;
    if (!reqToken) return { ok: false, step: 'token', body: 'no token' };

    out.step = 'turnstile';
    if (!window.turnstile) {
      await new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        s.async = true;
        s.onload = res;
        s.onerror = () => rej(new Error('turnstile script failed'));
        document.head.appendChild(s);
      });
    }
    const tTs = performance.now();
    const getAnswer = async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await new Promise((resolve, reject) => {
          const el = document.createElement('div');
          el.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;';
          document.body.appendChild(el);
          const timer = setTimeout(() => { try { el.remove(); } catch {} reject(new Error('turnstile timeout')); }, 30000);
          try {
            window.turnstile.render(el, {
              sitekey,
              action: 'api',
              callback: (tok) => { clearTimeout(timer); resolve(tok); },
              'error-callback': (e) => { clearTimeout(timer); reject(new Error('turnstile error ' + e)); },
              'timeout-callback': () => { clearTimeout(timer); reject(new Error('turnstile timeout-cb')); },
            });
          } catch (e) { clearTimeout(timer); reject(e); }
        }).catch((e) => ({ error: String(e && e.message || e) }));
        if (typeof res === 'string') return res;
        await new Promise(r => setTimeout(r, 1000));
      }
      return { error: 'turnstile failed after 2 attempts' };
    };
    const answer = await getAnswer();
    out.turnstileMs = Math.round(performance.now() - tTs);
    if (typeof answer !== 'string') return { ok: false, step: 'turnstile', body: answer.error, turnstileMs: out.turnstileMs };
    out.turnstileOk = true;

    const headers = {
      'content-type': 'application/json',
      'x-requested-with': 'XMLHttpRequest',
      'X-Request-Token': reqToken,
      'X-Human-Check': answer,
    };
    out.step = 'search';
    const sr = await fetch('/api/search/accounts', {
      method: 'POST', credentials: 'same-origin', headers,
      body: JSON.stringify({ input: target, cursor: 0, count: 20, tool: 'followers' }),
    });
    const sText = await sr.text();
    let sj = null; try { sj = JSON.parse(sText); } catch {}
    const accounts = (sj && sj.accounts) || [];
    const acc = accounts.find(a => String(a.username || '').toLowerCase() === target.toLowerCase());
    out.totalMs = Math.round(performance.now() - t0);
    if (!sr.ok) return { ok: false, step: 'search', status: sr.status, body: sText.slice(0, 240), ...out };
    if (!acc) return { ok: false, step: 'search', status: sr.status, body: 'no exact account; got ' + accounts.slice(0, 3).map(a => a.username).join(','), ...out };
    return { ok: true, step: 'search', account: acc.username, followers: acc.followers_count, ...out };
  } catch (e) {
    return { ok: false, step: out.step, body: String(e && e.message || e), ...out };
  }
}`;

module.exports = async function probe(req, res) {
  const t0 = Date.now();
  let browser = null;
  try {
    const chromiumMod = await import('@sparticuz/chromium');
    const chromium = chromiumMod.default || chromiumMod;
    const puppeteerMod = await import('puppeteer-core');
    const puppeteer = puppeteerMod.default || puppeteerMod;
    const execPath = await chromium.executablePath();
    const exeMs = Date.now() - t0;
    browser = await puppeteer.launch({
      args: [...chromium.args, '--disable-blink-features=AutomationControlled', '--lang=en-US'],
      defaultViewport: { width: 1366, height: 860 },
      executablePath: execPath,
      headless: true,
      ignoreDefaultArgs: ['--enable-automation'],
    });
    const launchMs = Date.now() - t0;
    const page = await browser.newPage();
    const ver = ((await browser.version()) || '').match(/[\d.]+/);
    const chromeVer = ver ? ver[0] : '131.0.0.0';
    const ua = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
    await page.setUserAgent(ua);
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
    const target = 'ductien01_';
    await page.goto('https://tikfollowers.com/free-tiktok-followers', { waitUntil: 'domcontentloaded', timeout: 40000 });
    await new Promise(r => setTimeout(r, 1200));
    const out = await page.evaluate(`(${PROBE_FN})(${JSON.stringify({ target })})`);
    res.status(200).json({ probe: out, ua, exeMs, launchMs, totalMs: Date.now() - t0 });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e && e.message ? e.message : e), stack: String(e && e.stack || '').slice(0, 600), totalMs: Date.now() - t0 });
  } finally {
    try { if (browser) await browser.close(); } catch { /* ignore */ }
  }
};
