// Probe: do the source adapters pass Cloudflare Turnstile from a GitHub Actions runner?
import { runSource, startBrowser, stopBrowser } from '../sources.mjs';

const target = process.argv[2] || 'ductien01_';
await startBrowser();
for (const source of ['tikfollowers', 'tikfames']) {
  const t0 = Date.now();
  const res = await runSource(source, { kind: 'followers', value: target });
  console.log(`[${source}] ${((Date.now() - t0) / 1000).toFixed(1)}s ${JSON.stringify(res)}`);
}
await stopBrowser();
process.exit(0);
