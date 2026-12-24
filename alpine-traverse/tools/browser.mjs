// Shared helpers for the browser-driven tools: a Vite dev server on a free
// port and a Chromium page with the game loaded.
import { createRequire } from 'module';
import { createServer } from 'vite';
import path from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function args(defaults = {}) {
  const out = { ...defaults };
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (!a[i].startsWith('--')) continue;
    const k = a[i].slice(2);
    out[k] = i + 1 < a.length && !a[i + 1].startsWith('--') ? a[++i] : true;
  }
  return out;
}

export async function openGame({ width = 1920, height = 1080, query = '', headed = false, gpu = false } = {}) {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { throw new Error('Playwright is required for this tool: npm i -D playwright && npx playwright install chromium'); }
  const server = await createServer({ root, logLevel: 'error', server: { port: 0, host: '127.0.0.1', hmr: false, watch: null } });
  await server.listen();
  const port = server.httpServer.address().port;
  const flags = gpu ? ['--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=default'] : ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'];
  const browser = await chromium.launch({ headless: !headed, args: flags });
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  const logs = [];
  page.on('console', (m) => { if (!/GPU stall|\[vite\]/.test(m.text())) logs.push(m.text()); });
  page.on('pageerror', (e) => logs.push('PAGE ERROR ' + e.message));
  await page.goto(`http://127.0.0.1:${port}/?${query}`);
  await page.waitForFunction(() => window.__alpine && window.__alpine.ready, null, { timeout: 180000 });
  await page.evaluate(() => window.__alpine.ready);
  const close = async () => { await browser.close(); await server.close(); };
  return { page, logs, close };
}
