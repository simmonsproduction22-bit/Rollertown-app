// Demo-mode browser check for the Zen Planner file import: preview (nothing
// changes), import refused without a matching preview, import, then the issues
// show up on Payments → Failed with a Zen Planner badge.
// Run: npm run build && npx next start, then BASE_URL=http://localhost:3000 node tests/e2e/zenplanner.cjs
const path = require('path');
const { chromium } = require('playwright');
const B = process.env.BASE_URL ?? 'http://localhost:3000';
const FILE = path.join(__dirname, 'fixtures', 'zenplanner-declined-sample.csv');
const flash = (p) => p.evaluate(() => document.querySelector('[role=status],[role=alert]')?.textContent ?? '');
const act = async (p, sel) => {
  const before = await flash(p); const url = p.url();
  await p.click(sel);
  await p.waitForFunction(([b, u]) => { const t = document.querySelector('[role=status],[role=alert]')?.textContent ?? ''; return /[?&](msg|err)=/.test(location.search) && t !== '' && (t !== b || location.href !== u); }, [before, url], { timeout: 15000 });
  await p.waitForLoadState('networkidle');
  return flash(p);
};
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext(); await ctx.addCookies([{ name: 'gp_demo_role', value: 'owner', url: B }]);
  const p = await ctx.newPage();
  const out = {};
  await p.goto(B + '/app/settings?tab=integrations#zenplanner');
  await p.setInputFiles('#zenplanner input[name=file]', FILE);
  out.importWithoutPreview = await act(p, '#zenplanner button[value=import]');
  await p.setInputFiles('#zenplanner input[name=file]', FILE);
  out.preview = await act(p, '#zenplanner button[value=preview]');
  out.columnsShown = await p.locator('#zenplanner select[name=map_amount]').inputValue();
  await p.goto(B + '/app/payments?tab=failed&source=zenplanner');
  out.zpRowsAfterPreview = await p.locator('tbody tr:has-text("Zen Planner")').count();
  await p.goto(B + '/app/settings?tab=integrations#zenplanner');
  await p.setInputFiles('#zenplanner input[name=file]', FILE);
  out.import = await act(p, '#zenplanner button[value=import]');
  await p.locator('#zenplanner').screenshot({ path: 'docs/screenshots/settings-zenplanner.png' });
  await p.goto(B + '/app/payments?tab=failed&source=zenplanner');
  out.zpRowsAfterImport = await p.locator('tbody tr:has-text("Zen Planner")').count();
  out.names = await p.locator('tbody tr td:first-child a').allTextContents();

  // Recording a payment here doesn't change Zen Planner: the page says so, and a re-import keeps Zen Planner's amount.
  await p.locator('tbody tr:has-text("Zen Planner") a:has-text("Contact")').first().click();
  await p.waitForLoadState('networkidle');
  const issueUrl = p.url().split('?')[0];
  out.owedBefore = await p.locator('dt:has-text("Owed") + dd').textContent();
  out.mismatchBefore = await p.locator('[data-source-mismatch]').count();
  await p.fill('[data-record-payment] input[name=amount]', '10');
  await p.selectOption('[data-record-payment] select[name=via]', 'cash');
  out.partPayment = await act(p, '[data-record-payment] button');
  out.mismatchAfterPayment = await p.locator('[data-source-mismatch]').count();
  await p.goto(B + '/app/settings?tab=integrations#zenplanner');
  await p.setInputFiles('#zenplanner input[name=file]', FILE);
  out.reimport = await act(p, '#zenplanner button[value=import]');
  await p.goto(issueUrl);
  out.owedAfterReimport = await p.locator('dt:has-text("Owed") + dd').textContent();
  out.mismatchAfterReimport = await p.locator('[data-source-mismatch]').count();
  await p.screenshot({ path: 'docs/screenshots/billing-issue-zenplanner-paid.png', fullPage: true });
  console.log(JSON.stringify(out, null, 2));
  await b.close();
})().catch((e) => { console.error(e); process.exit(1); });
