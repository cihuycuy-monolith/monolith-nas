// Menjalankan antarmuka asli melawan monolithd di peramban tanpa layar, menyimpan
// tangkapan layar, dan gagal bila ada galat halaman atau jawaban server 5xx.
import { chromium } from 'playwright';

const base = 'http://127.0.0.1:3000';
const out = process.env.SHOTS || 'shots';
const password = 'Uji-Monolith-2026!';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1366, height: 800 } });
const errors = [];
const failed = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('response', (r) => {
  const path = new URL(r.url()).pathname;
  if (path.startsWith('/api/') && r.status() >= 400) failed.push(`${r.status()} ${r.request().method()} ${path}`);
});
const shot = async (name) => { await page.waitForTimeout(1000); await page.screenshot({ path: `${out}/${name}.png` }); };

await page.goto(base);
await page.locator('button[type=submit]').waitFor();
await shot('1-wizard');
const status = await page.evaluate(async (pw) => {
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' };
  const r = await fetch('/api/auth/setup', {
    method: 'POST', headers,
    body: JSON.stringify({ username: 'admin', password: pw, confirmPassword: pw }),
  });
  const { csrfToken } = await r.json();
  headers['X-CSRF-Token'] = csrfToken;
  const post = (url, body) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  await post('/api/files/create-text', { parentPath: 'Documents', name: 'catatan.txt', content: 'halo' });
  await post('/api/users/create', { username: 'budi', displayName: 'Budi', password: pw });
  const form = new FormData();
  const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 200 });
  const g = canvas.getContext('2d');
  g.fillStyle = '#c85'; g.fillRect(0, 0, 320, 200); g.fillStyle = '#246'; g.fillRect(40, 40, 160, 100);
  form.append('file', await new Promise((done) => canvas.toBlob(done, 'image/png')), 'foto.png');
  const up = await fetch('/api/files/upload?scope=personal&path=Gallery', { method: 'POST', headers: { 'X-CSRF-Token': csrfToken }, body: form });
  return [r.status, up.status].join(',');
}, password);
if (status !== '201,201') throw new Error(`setup/unggah gagal: ${status}`);

const open = async () => { await page.goto(base); await page.getByTestId('desktop-dock').waitFor(); };
await open();
await shot('2-desktop');
await page.getByTestId('dock-launchpad').click();
await shot('3-launcher');
for (const app of ['finder', 'photos', 'videos', 'music', 'backup', 'activity', 'app_center', 'trash', 'settings']) {
  await open();
  await page.getByTestId(`dock-app-${app}`).click();
  await shot(`4-${app}`);
}
for (const section of ['appearance', 'users', 'apps', 'storage', 'network', 'update', 'system', 'about']) {
  const nav = page.getByTestId(`settings-nav-${section}`);
  if (await nav.count()) { await nav.click(); await shot(`5-settings-${section}`); }
}
const about = await page.getByTestId('about-monolith-card').innerText();

// Tampilan baru 1.3.3.
await open();
await page.getByTestId('monolith-brand-trigger').click();
await shot('6-menu-tentang');
await open();
await page.getByTestId('control-panel-trigger').click();
await page.getByTestId('panel-user-toggle').click();
await page.getByTestId('panel-shutdown-btn').click();
await page.getByTestId('shutdown-confirm-modal').waitFor();
await shot('7-shutdown');
await open();
await page.getByTestId('dock-app-finder').click();
await page.getByText('Documents', { exact: true }).last().dblclick();
await page.locator('[data-finder-item="Documents/catatan.txt"]').click();
await shot('8-terpilih');
await page.locator('[data-finder-item="Documents/catatan.txt"]').click({ button: 'right' });
await page.getByTestId('menu-copy').click();
await page.getByTestId('folder-picker').waitFor();
await page.getByTestId('picker-new-folder').click();
await shot('9-pilih-folder');

// File Manager: tombol tampilan, menu klik kanan, urutan kolom, dan dialog berbagi.
await open();
await page.getByTestId('dock-app-finder').click();
await page.getByTestId('view-grid').click();
await shot('9b-grid');
const ruang = await page.getByTestId('finder-body').boundingBox();
await page.mouse.click(ruang.x + ruang.width - 20, ruang.y + ruang.height - 20, { button: 'right' });
await page.getByTestId('menu-new-file').waitFor();
await shot('9a-menu-kosong');
await page.keyboard.press('Escape');
await page.getByTestId('view-list').click();
await page.getByTestId('sort-size').click();
await page.getByTestId('sort-size').click();
await page.waitForTimeout(3000); // ukuran folder dihitung di belakang layar
await shot('9c-urut-ukuran');
await page.locator('[data-finder-item="Documents"]').click({ button: 'right' });
await page.getByTestId('menu-share').waitFor();
await shot('9d-klik-kanan');
await page.getByTestId('menu-share').click();
await page.getByTestId('share-dialog').waitFor();
await shot('9e-berbagi');
await open();
await page.getByTestId('dock-app-finder').click();
await page.locator('[data-finder-item="Gallery"]').dblclick();
await page.locator('[data-finder-item="Gallery/foto.png"]').click({ button: 'right' });
await page.getByTestId('menu-wallpaper').click();
await page.getByRole('status').waitFor();
await shot('9f-wallpaper');

// Windows mengirim "contextmenu" setelah tombol kanan dilepas; Chromium di Linux saat ditekan.
// Tirukan urutan Windows: menu berkas harus tetap terbuka dan menu desktop tidak boleh muncul.
await open();
await page.evaluate(() => {
  window.addEventListener('contextmenu', (e) => {
    if (e.isTrusted) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  window.addEventListener('mouseup', (e) => {
    if (e.button !== 2) return;
    const { clientX, clientY } = e;
    setTimeout(() => document.elementFromPoint(clientX, clientY)?.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY, button: 2 })), 50);
  }, true);
});
const harusAda = async (ids, tidak) => {
  await page.waitForTimeout(500);
  for (const id of ids) await page.getByTestId(id).waitFor();
  for (const id of tidak) if (await page.getByTestId(id).count()) throw new Error(`menu ${id} tidak boleh ada`);
  if (await page.getByText('Change Wallpaper...').count()) throw new Error('menu desktop muncul di aplikasi');
};
await page.getByTestId('dock-app-finder').click();
await page.locator('[data-finder-item="Documents"]').click({ button: 'right' });
await harusAda(['menu-open', 'menu-share', 'menu-properties'], ['menu-paste', 'menu-wallpaper', 'menu-new-file']);
await shot('9p-menu-folder-windows');
await page.keyboard.press('Escape');
const kosong = await page.getByTestId('finder-body').boundingBox();
await page.mouse.click(kosong.x + kosong.width - 20, kosong.y + kosong.height - 20, { button: 'right' });
await harusAda(['menu-new-file', 'menu-new-folder', 'menu-upload-files', 'menu-upload-folder', 'menu-paste'], ['menu-open']);
if (!(await page.getByTestId('menu-paste').isDisabled())) throw new Error('paste harus nonaktif sebelum menyalin');
await page.keyboard.press('Escape');
await page.locator('[data-finder-item="Gallery"]').dblclick();
await page.locator('[data-finder-item="Gallery/foto.png"]').click({ button: 'right' });
await harusAda(['menu-open', 'menu-wallpaper', 'menu-properties'], ['menu-share', 'menu-paste']);
await page.getByTestId('menu-clipboard-copy').click();
await page.mouse.click(kosong.x + kosong.width - 20, kosong.y + kosong.height - 20, { button: 'right' });
await harusAda(['menu-paste'], []);
if (await page.getByTestId('menu-paste').isDisabled()) throw new Error('paste harus aktif setelah menyalin');
await shot('9q-menu-kosong-paste');
await page.keyboard.press('Escape');
await open();
await page.getByTestId('dock-app-photos').click();
await page.getByRole('button', { name: 'foto.png' }).click();
await page.getByTestId('photos-preview').click({ button: 'right' });
await harusAda(['photo-menu-copy', 'photo-menu-wallpaper'], []);
await shot('9r-menu-foto');

// Blok berkas dengan menggeser tombol kanan, dan Ctrl+A.
await open();
await page.getByTestId('dock-app-finder').click();
await page.locator('[data-finder-item="Documents"]').waitFor();
const body = await page.getByTestId('finder-body').boundingBox();
await page.mouse.move(body.x + body.width - 20, body.y + body.height - 20);
await page.mouse.down({ button: 'right' });
await page.mouse.move(body.x + 10, body.y + 40, { steps: 12 });
await shot('9g-blok');
await page.mouse.up({ button: 'right' });
await page.keyboard.press('Escape');
await page.keyboard.press('Control+a');
await shot('9h-ctrl-a');

// Nama sama memunculkan pilihan, dan salinan masuk ke notifikasi.
const pilihSalinan = async () => {
  await open();
  await page.getByTestId('dock-app-finder').click();
  await page.locator('[data-finder-item="Documents"]').dblclick();
  await page.locator('[data-finder-item="Documents/catatan.txt"]').click({ button: 'right' });
  await page.getByTestId('menu-copy').click();
  await page.getByTestId('folder-picker').waitFor();
};
await page.evaluate(async () => {
  const me = await (await fetch('/api/auth/status')).json();
  await fetch('/api/files/create-text', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH', 'X-CSRF-Token': me.csrfToken },
    body: JSON.stringify({ parentPath: '', name: 'catatan.txt', content: 'lama' }),
  });
});
await pilihSalinan();
await page.getByTestId('transfer-submit').click();
await page.getByTestId('conflict-dialog').waitFor();
await shot('9i-nama-sama');
await page.getByTestId('conflict-keep').click();
await page.getByTestId('notification-toasts').getByTestId('notice-card').first().waitFor();
await shot('9j-notifikasi');
await page.getByTestId('control-panel-trigger').click();
await page.getByTestId('notification-list').waitFor();
await shot('9k-panel-notifikasi');

// Pencarian launcher dan kartu Storage yang melebar.
await open();
await page.getByTestId('dock-launchpad').click();
await page.getByTestId('launchpad-search-input').fill('cat');
await page.getByTestId('smart-search-hit-catatan.txt').first().waitFor();
await shot('9m-cari');
await open();
await page.getByTestId('dock-app-settings').click();
// Server uji tidak punya /DATA terpasang; isi contoh agar bar-nya bisa diperiksa.
const GB = 1e9;
const drive = (id, label, diskPath, size, used) => ({
  kind: 'partition', id, diskName: id, diskPath, label, model: label, fsType: 'ext4', deviceTypeLabel: 'SSD',
  sizeBytes: size, totalBytes: size, usedBytes: used, freeBytes: size - used, mounted: true,
  mountPoint: id === 'home' ? '/DATA' : '/run/media/' + label, diskId: null, isFormatted: true,
  isSystemDisk: id === 'home', isSystemPartition: false, readOnly: false,
});
await page.route('**/api/storage/drives', (route) => route.fulfill({ json: {
  formattedTotalBytes: 2150 * GB, formattedUsedBytes: 900 * GB, formattedFreeBytes: 1250 * GB, usagePercent: 42,
  items: [drive('home', 'Home', '/dev/sda', 138 * GB, 70 * GB), drive('hdd', 'Arsip', '/dev/sdb', 2000 * GB, 800 * GB), drive('usb', 'Flashdisk', '/dev/sdc', 16 * GB, 4 * GB)],
} }));
await page.route('**/api/storage/usage', (route) => route.fulfill({ json: {
  pending: false, mounts: { home: { image: 12 * GB, video: 30 * GB, audio: 6 * GB, document: 3 * GB, archive: 4 * GB } },
} }));
await page.getByTestId('settings-nav-storage').click();
await page.getByTestId('all-drives-card').waitFor();
await shot('9n-storage');
const disk = page.locator('[data-testid^="disk-row-"]');
if (await disk.count()) {
  await disk.first().click();
  await shot('9o-storage-melebar');
}

await page.unroute('**/api/storage/drives');
await page.unroute('**/api/storage/usage');

// Trash: klik kanan di dock.
await open();
await page.getByTestId('dock-app-trash').click({ button: 'right' });
await shot('9l-menu-trash');

// App Center: beranda toko, halaman detail, dan instal kustom.
await open();
await page.getByTestId('dock-app-app_center').click();
await page.getByTestId('appcenter-catalog-grid').waitFor();
await page.waitForTimeout(3000); // ikon dan gambar dari internet
await shot('10-toko');
await page.getByTestId('featured-next').click();
await shot('10a-unggulan-berikut');
await page.getByTestId('catalog-card-syncthing').locator('button').first().click();
await page.getByTestId('appstore-detail').waitFor();
await page.waitForTimeout(3000);
await shot('11-detail');
await page.getByTestId('screenshot-thumb').first().click();
await page.getByTestId('screenshot-viewer').waitFor();
await shot('11a-screenshot-besar');
await page.keyboard.press('Escape');
await page.getByTestId('appstore-customize').click();
await page.getByTestId('appstore-custom-form').waitFor();
await shot('12-instal-kustom');
await page.getByTestId('appstore-back').click();
await page.getByTestId('appcenter-catalog-grid').waitFor();

// Tema terang.
const light = () => page.evaluate(() => document.documentElement.classList.remove('dark'));
await open();
await page.getByTestId('dock-app-finder').click();
await light();
await page.locator('[data-finder-item="Documents"]').click({ button: 'right' });
await shot('15-terang-klik-kanan');
await open();
await page.getByTestId('dock-app-settings').click();
await light();
await page.getByTestId('settings-nav-appearance').click();
await shot('16-terang-settings');
await open();
await page.getByTestId('control-panel-trigger').click();
await page.getByTestId('panel-user-toggle').click();
await light();
await page.getByTestId('panel-reboot-btn').hover();
await shot('17-terang-panel');
await open();
await page.getByTestId('dock-app-app_center').click();
await page.getByTestId('appcenter-catalog-grid').waitFor();
await light();
await page.waitForTimeout(3000);
await shot('18-terang-toko');

// Tema gelap, untuk memeriksa tombol dan warna pilihan.
await page.evaluate(() => document.documentElement.classList.add('dark'));
await shot('13-gelap-toko');
await page.getByTestId('control-panel-trigger').click();
await page.getByTestId('panel-user-toggle').click();
await page.evaluate(() => document.documentElement.classList.add('dark'));
await shot('14-gelap-panel');

// Keluar lalu masuk lagi lewat formulir sungguhan.
await page.context().clearCookies();
await page.goto(base);
await page.locator('input[type=password]').fill(password);
await page.locator('input:not([type=password])').first().fill('admin');
await page.locator('button[type=submit]').click();
await page.getByTestId('desktop-dock').waitFor();
await browser.close();
console.log('Jawaban API >= 400:', JSON.stringify([...new Set(failed)]));
if (!about.includes('MonolithOS Granite') || !about.includes('1.3.3')) throw new Error(`About salah: ${about}`);
if (errors.length) throw new Error(errors.join('\n'));
if (failed.some((f) => f.startsWith('5') || f.startsWith('404'))) throw new Error('ada API yang belum ditangani');
console.log('OK');
