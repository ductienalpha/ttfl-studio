// machine-tunnel.mjs — bật/tắt "dùng máy tôi" cho web.
// Chạy: node scripts/machine-tunnel.mjs
//  - mở cloudflared quick tunnel trỏ vào server local (127.0.0.1:8787)
//  - đẩy URL tunnel lên branch ttfl-state (ttfl-state/machine.json) để Vercel proxy dùng
//    khi nút "Máy tôi: BẬT" được bật
//  - Ctrl+C: xoá URL (machine.json rỗng) + tắt tunnel -> web không dùng máy nữa
import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const REPO = process.env.GITHUB_REPOSITORY || 'ductienalpha/ttfl-studio';
const BRANCH = 'ttfl-state';
const LOCAL_PORT = process.env.TTFL_PORT || '8787';
const CLOUDFLARED = [
  'C:/Users/DUC TIEN/AppData/Local/Temp/opencode/ttfl/cloudflared.exe',
  'cloudflared',
].find(p => p === 'cloudflared' || existsSync(p));

function putMachine(url) {
  const body = JSON.stringify({ url, updatedAt: new Date().toISOString() }, null, 2) + '\n';
  const content = Buffer.from(body).toString('base64');
  let sha = null;
  try {
    const cur = JSON.parse(execFileSync('gh', ['api', `repos/${REPO}/contents/ttfl-state/machine.json?ref=${BRANCH}`], { encoding: 'utf8' }));
    sha = cur.sha;
  } catch { /* chưa có file */ }
  const payload = { message: url ? 'machine: tunnel on' : 'machine: tunnel off', content, branch: BRANCH, ...(sha ? { sha } : {}) };
  execFileSync('gh', ['api', '-X', 'PUT', `repos/${REPO}/contents/ttfl-state/machine.json`, '--input', '-'], { input: JSON.stringify(payload), encoding: 'utf8' });
  console.log('[machine] machine.json ->', url || '(empty)');
}

console.log('[machine] mở tunnel tới http://127.0.0.1:' + LOCAL_PORT + ' ...');
const child = spawn(CLOUDFLARED, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:' + LOCAL_PORT], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let url = '';
let stopping = false;
const onData = (buf) => {
  const text = buf.toString();
  const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
  if (m && !url) {
    url = m[0];
    console.log('[machine] tunnel URL:', url);
    try { putMachine(url); } catch (e) { console.log('[machine] push lỗi:', e.message); }
  }
};
child.stdout.on('data', onData);
child.stderr.on('data', onData);

async function stop() {
  if (stopping) return;
  stopping = true;
  try { putMachine(''); } catch { /* ignore */ }
  try { child.kill(); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
child.on('exit', (code) => {
  if (!stopping) {
    try { putMachine(''); } catch { /* ignore */ }
    console.log('[machine] cloudflared thoát (code ' + code + ')');
    process.exit(0);
  }
});
