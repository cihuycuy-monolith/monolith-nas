// Runs the preview server's UI in a headless browser and saves screenshots for review.
import { chromium } from 'playwright';

const base = 'http://127.0.0.1:3000';
const out = process.env.SHOTS || 'shots';
const password = 'Uji-Monolith-2026!';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1366, height: 800 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const shot = async (name) => { await page.waitForTimeout(800); await page.screenshot({ path: `${out}/${name}.png` }); };

await page.goto(base);
await page.locator('button[type=submit]').waitFor();
await shot('1-wizard');
const status = await page.evaluate(async (pw) => {
  const r = await fetch('/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
    body: JSON.stringify({ username: 'admin', password: pw, confirmPassword: pw }),
  });
  return r.status;
}, password);
if (status >= 300) throw new Error(`setup gagal: ${status}`);
await page.reload();
await page.getByTestId('desktop-dock').waitFor();
await shot('2-desktop');
await page.getByTestId('dock-launchpad').click();
await shot('3-launcher');
await page.getByTestId('launchpad-app-finder').click();
await shot('4-file-manager');
await page.getByTestId('dock-launchpad').click();
await page.getByTestId('launchpad-app-settings').click();
await page.getByTestId('settings-nav-about').click();
await page.getByTestId('about-monolith-card').waitFor();
await shot('5-about');
const about = await page.getByTestId('about-monolith-card').innerText();
await browser.close();
if (!about.includes('MonolithOS Granite') || !about.includes('1.2.3')) throw new Error(`About salah: ${about}`);
if (errors.length) throw new Error(errors.join('\n'));
console.log('OK');
