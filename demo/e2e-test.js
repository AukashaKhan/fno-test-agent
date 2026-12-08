// End-to-end check of the demo: starts the website with the simulated F&O site and
// the scripted agent, runs the purchase order test through the real page, and saves
// a screenshot and the written test case in ./e2e-output.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'e2e-output');
fs.mkdirSync(OUT, { recursive: true });
await import('./run-demo.js');
await new Promise((r) => setTimeout(r, 1500));

async function launch() {
  let last;
  for (const opt of [{ channel: 'chrome' }, { channel: 'msedge' }, {}]) {
    try { return await chromium.launch({ headless: true, ...opt }); } catch (e) { last = e; }
  }
  throw last;
}

let code = 0;
const browser = await launch();
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.goto('http://localhost:4000/');
  await page.click('#open');
  await page.waitForFunction(() => document.getElementById('viewPill').textContent === 'signed in', null, { timeout: 60_000 });
  await page.click('#send');
  for (let i = 0; i < 2; i++) {
    await page.waitForFunction((n) => document.querySelectorAll('.msg.appr').length > n, i, { timeout: 90_000 });
    await page.locator('.msg.appr button:not(.danger)').last().click();
  }
  await page.waitForSelector('.tc', { timeout: 90_000 });
  await page.waitForFunction(() => document.getElementById('stop').hidden, null, { timeout: 60_000 });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(OUT, 'demo-run.png') });

  const result = await page.locator('.tc').first().innerText();
  const script = await page.locator('pre.code').innerText();
  if (!script.includes("from '@playwright/test'") || !script.includes('.click()')) throw new Error('No Playwright script was generated.');
  const dir = path.join(OUT, '..', 'testcases');
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) fs.copyFileSync(path.join(dir, f), path.join(OUT, f));
  if (!/Overall result:\s*Pass/.test(result)) throw new Error('The demo test case did not pass:\n' + result);
  console.log('Demo run passed.\n\n' + result + '\n\nGenerated Playwright script:\n\n' + script);
} catch (e) {
  code = 1;
  console.error(e);
} finally {
  await browser.close().catch(() => {});
  process.exit(code);
}
