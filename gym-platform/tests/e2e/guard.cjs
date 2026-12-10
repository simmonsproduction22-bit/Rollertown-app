// A double tap on "Charge" must charge once. Also checks the security headers and the not-found page.
// Run: npm run build && npm run e2e guard
const { chromium } = require('playwright');
const assert = (ok, msg) => { if (!ok) throw new Error('FAILED: ' + msg); console.log('ok  ' + msg); };
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage();
  const B = process.env.BASE_URL ?? 'http://localhost:3000';
  await p.context().addCookies([{ name: 'gp_demo_role', value: 'owner', url: B }]);
  const url = B + '/app/members/d0000000-0000-4000-8000-0000000000e1';
  const res = await p.goto(url);
  const h = res.headers();
  assert(h['x-frame-options'] === 'DENY' && /frame-ancestors 'none'/.test(h['content-security-policy'] ?? ''), 'pages cannot be framed by another site');
  assert(h['x-content-type-options'] === 'nosniff' && !!h['strict-transport-security'], 'security headers are sent');
  const rows = () => p.locator('section:has-text("Payments & refunds") li, section:has-text("Payments & refunds") tr').count();
  const before = await rows();
  // Two submits of the same form in the same instant, the way a double tap arrives.
  await p.evaluate(() => {
    const f = [...document.querySelectorAll('form')].find((x) => x.querySelector('select[name=productId]'));
    f.requestSubmit(); f.requestSubmit(); f.requestSubmit();
  });
  await p.waitForURL(/msg=|err=/, { timeout: 15000 });
  await p.waitForLoadState('networkidle');
  await p.goto(url);
  const after = await rows();
  assert(after - before === 1, `a triple tap on Charge made one payment (payments list grew by ${after - before})`);
  // The guard lets the next, separate sale through.
  await p.locator('form:has(select[name=productId]) button').click();
  await p.waitForURL(/msg=|err=/, { timeout: 15000 });
  await p.goto(url);
  assert((await rows()) - after === 1, 'a later, separate sale still goes through');
  const nf = await p.goto(B + '/app/members/not-a-real-id');
  assert(nf.status() === 404 || /not found|doesn.t go anywhere|No such/i.test(await p.locator('body').innerText()), 'a mistyped member link shows a not-found page');
  await b.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
