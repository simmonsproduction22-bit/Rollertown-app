// Demo-mode browser test for the member phone app: install details named for
// the gym, the check-in code available with no signal, a plain offline page
// for everything else, and the saved page removed on sign-out.
// Run: npm run build && npm run e2e pwa
const { chromium } = require('playwright');
(async () => {
  const B = process.env.BASE_URL ?? 'http://localhost:3000';
  const out = {}; const fail = (m) => { throw new Error(m); };
  const b = await chromium.launch();
  const c = await b.newContext({ viewport: { width: 390, height: 844 } });
  await c.addCookies([{ name: 'gp_demo_role', value: 'member', url: B }]);
  const p = await c.newPage();

  // Install details.
  const man = await (await c.request.get(B + '/m/manifest.webmanifest')).json();
  out.installName = man.name; out.startUrl = man.start_url; out.icons = man.icons.length;
  if (man.name !== 'Fortis MMA' || man.start_url !== '/m' || man.display !== 'standalone') fail('manifest: ' + JSON.stringify(man));
  const icon = await c.request.get(B + '/m/icon?size=192');
  out.iconType = icon.headers()['content-type'];
  if (!icon.ok() || !/image\/png/.test(out.iconType)) fail('icon: ' + icon.status() + ' ' + out.iconType);

  await p.goto(B + '/m');
  out.manifestLink = await p.locator('link[rel=manifest]').getAttribute('href');
  if (out.manifestLink !== '/m/manifest.webmanifest') fail('manifest link: ' + out.manifestLink);
  // Wait for offline support to take over, then load once more so the page is saved.
  await p.evaluate(() => navigator.serviceWorker.ready);
  await p.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 15000 });
  await p.reload(); await p.waitForLoadState('networkidle');
  const qrOnline = await p.locator('[aria-label="Your check-in QR code"] svg').count();
  if (!qrOnline) fail('no QR code on the member home page');

  // No signal: the check-in code still shows; other pages show the offline page.
  await c.setOffline(true);
  await p.reload();
  out.qrOffline = await p.locator('[aria-label="Your check-in QR code"] svg').count();
  if (!out.qrOffline) fail('QR code missing offline');
  await p.goto(B + '/m/book').catch(() => {});
  out.offlinePage = (await p.locator('h1').textContent().catch(() => ''))?.trim();
  if (!/offline/i.test(out.offlinePage ?? '')) fail('offline page: ' + out.offlinePage);

  // Sign-out (the sign-in page loading) removes the saved copy.
  await c.setOffline(false);
  await p.goto(B + '/login'); await p.waitForLoadState('networkidle');
  await c.setOffline(true);
  await p.goto(B + '/m').catch(() => {});
  out.afterSignOut = (await p.locator('h1').textContent().catch(() => ''))?.trim();
  if (!/offline/i.test(out.afterSignOut ?? '')) fail('saved member page survived sign-out: ' + out.afterSignOut);
  out.qrAfterSignOut = await p.locator('[aria-label="Your check-in QR code"]').count();
  if (out.qrAfterSignOut) fail('QR code still shown after sign-out');

  console.log(JSON.stringify(out, null, 1));
  await b.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
