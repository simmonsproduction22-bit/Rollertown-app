// Demo-mode browser test for the kiosk camera scanner. Chromium is given a
// fake camera that shows a member's QR code; the kiosk should read it and
// check them in. Also checks the "no camera" message. Sample data only.
// Run: npm run build && npm run e2e kiosk
const { chromium } = require('playwright');
const QRCode = require('qrcode');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MEMBER = 'd0000000-0000-4000-8000-0000000000e1';
const GUARDIAN = 'd0000000-0000-4000-8000-0000000000e2';
const token = (member = MEMBER, when = new Date()) => {
  const d = when.toISOString().slice(0, 10).replace(/-/g, '');
  const sig = crypto.createHmac('sha256', process.env.WEBHOOK_SIGNING_SECRET || 'dev-only-qr-secret').update(`${member}.${d}`).digest('base64url').slice(0, 22);
  return `${member}.${d}.${sig}`;
};

/** A short Y4M video (what Chromium's fake camera plays) showing one QR code. */
function qrVideo(text, file) {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size, cell = 8, quiet = 4, W = 640, H = 480;
  const side = (n + quiet * 2) * cell, ox = Math.floor((W - side) / 2), oy = Math.floor((H - side) / 2);
  const y = Buffer.alloc(W * H, 255);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.modules.get(r, c))
    for (let dy = 0; dy < cell; dy++) y.fill(0, (oy + (r + quiet) * cell + dy) * W + ox + (c + quiet) * cell, (oy + (r + quiet) * cell + dy) * W + ox + (c + quiet + 1) * cell);
  const uv = Buffer.alloc((W * H) / 2, 128);
  const frame = Buffer.concat([Buffer.from('FRAME\n'), y, uv]);
  fs.writeFileSync(file, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`), ...Array(10).fill(frame)]));
}

(async () => {
  const B = process.env.BASE_URL ?? 'http://localhost:3000';
  const out = {}; const fail = (m) => { throw new Error(m); };
  const video = path.join(os.tmpdir(), `kiosk-qr-${process.pid}.y4m`);
  qrVideo(token(), video);

  // 1. Fake camera showing the member's code.
  let b = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${video}`] });
  let c = await b.newContext({ viewport: { width: 820, height: 1180 }, permissions: ['camera'] });
  await c.addCookies([{ name: 'gp_demo_role', value: 'front_desk', url: B }]);
  let p = await c.newPage();
  await p.goto(B + '/kiosk');
  out.heading = (await p.locator('h1').textContent())?.trim();
  if (!/iron mma/i.test(out.heading ?? '')) fail('kiosk heading: ' + out.heading);
  await p.locator('button:has-text("Scan with camera")').click();
  await p.waitForURL(/msg=|err=/, { timeout: 20000 });
  out.scanned = (await p.locator('[role=status]').first().textContent())?.trim();
  if (!/checked in/.test(out.scanned ?? '')) fail('camera scan: ' + out.scanned);
  // The same code again is refused, not double-counted.
  await p.locator('button:has-text("Scan with camera")').click();
  await p.waitForURL(/err=/, { timeout: 20000 });
  out.secondScan = (await p.locator('[role=status]').first().textContent())?.trim();
  if (!/already checked in/.test(out.secondScan ?? '')) fail('second scan: ' + out.secondScan);
  await b.close();
  fs.rmSync(video, { force: true });

  // 2. Camera blocked: a plain message, and typing a name still works.
  b = await chromium.launch();
  c = await b.newContext({ viewport: { width: 390, height: 844 } });
  await c.addCookies([{ name: 'gp_demo_role', value: 'front_desk', url: B }]);
  p = await c.newPage();
  await p.goto(B + '/kiosk');
  await p.locator('button:has-text("Scan with camera")').click();
  out.noCamera = (await p.locator('[data-qr-scanner] [role=alert]').textContent({ timeout: 10000 }))?.trim();
  if (!/camera/i.test(out.noCamera ?? '')) fail('no-camera message: ' + out.noCamera);
  out.noSideScroll = await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  if (!out.noSideScroll) fail('kiosk scrolls sideways on a phone');
  await b.close();

  // 3. No internet: a scanned code is saved on the tablet, then sent when the connection returns.
  //    A scan older than two hours is not counted and is listed for the front desk.
  b = await chromium.launch();
  c = await b.newContext({ viewport: { width: 820, height: 1180 } });
  await c.addCookies([{ name: 'gp_demo_role', value: 'front_desk', url: B }]);
  p = await c.newPage();
  await p.goto(B + '/kiosk');
  await p.waitForLoadState('networkidle');
  const old = new Date(Date.now() - 3 * 3600_000);
  await p.evaluate((scan) => localStorage.setItem('gp_kiosk_offline_scans', JSON.stringify([scan])), { token: token(MEMBER, old), at: old.toISOString() });
  await c.setOffline(true);
  out.offlineBanner = (await p.locator('[data-offline-banner]').textContent({ timeout: 5000 }))?.trim();
  await p.fill('#token', 'not-a-code');
  await p.press('#token', 'Enter');
  out.offlineBadCode = (await p.locator('[data-offline-note]').textContent())?.trim();
  await p.fill('#token', token(GUARDIAN));
  await p.press('#token', 'Enter');
  out.offlineSaved = (await p.locator('[data-offline-note]').textContent())?.trim();
  out.offlineWaiting = (await p.locator('[data-offline-waiting]').textContent())?.trim();
  out.stayedOnKiosk = p.url().replace(B, '');
  if (!/Saved/.test(out.offlineSaved ?? '') || !/^2 saved/.test(out.offlineWaiting ?? '') || out.stayedOnKiosk !== '/kiosk') fail('offline save: ' + JSON.stringify(out));
  await c.setOffline(false);
  out.offlineReport = (await p.locator('[data-offline-report]').textContent({ timeout: 15000 }))?.trim();
  if (!/Checked in from saved scans: Priya Shah/.test(out.offlineReport ?? '')) fail('offline sync: ' + out.offlineReport);
  if (!/more than 2 hours old[^.]*\.[^.]*Alex Morgan/.test(out.offlineReport ?? '')) fail('late scan not listed: ' + out.offlineReport);
  out.queueAfter = await p.evaluate(() => localStorage.getItem('gp_kiosk_offline_scans'));
  if (out.queueAfter !== '[]') fail('queue not cleared: ' + out.queueAfter);
  await b.close();
  console.log(JSON.stringify(out, null, 1));
})().catch((e) => { console.error(e.message); process.exit(1); });
