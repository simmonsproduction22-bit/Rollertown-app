// Demo-mode browser check of the Today home screen on a phone: every button
// does its real thing against the sample data and the lists update.
// Nothing is sent: demo mode has no Twilio or email keys, and billing texts are
// recorded as "not sent" unless OUTREACH_SEND_ENABLED=true.
// Run: npm run build && npx next start, then BASE_URL=http://localhost:3000 node tests/e2e/today.cjs
const { chromium } = require('playwright');
const B = process.env.BASE_URL || 'http://localhost:3000';
const flash = (p) => p.evaluate(() => document.querySelector('[role=status],[role=alert]')?.textContent ?? '');
const act = async (p, sel) => {
  const before = await flash(p); const url = p.url();
  await p.click(sel);
  await p.waitForFunction(([b, u]) => { const t = document.querySelector('[role=status],[role=alert]')?.textContent ?? ''; return /[?&](msg|err)=/.test(location.search) && t !== '' && (t !== b || location.href !== u); }, [before, url], { timeout: 15000 });
  await p.waitForLoadState('networkidle');
  return flash(p);
};
const count = (p, s) => p.locator(`[data-section=${s}] [data-item]`).count();
const total = async (p) => (await p.locator('[data-total]').textContent())?.trim();

(async () => {
  const b = await chromium.launch();
  const as = async (role) => {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    await ctx.addCookies([{ name: 'gp_demo_role', value: role, url: B }]);
    return ctx.newPage();
  };
  const out = {};

  // Branding is three settings: name, logo, accent color.
  const owner = await as('owner');
  await owner.goto(B + '/app/settings?tab=branding');
  await owner.fill('input[name=name]', 'Northside Grappling');
  await owner.fill('input[name=brand_color]', '#0f766e');
  await owner.fill('input[name=logo_url]', 'http://not-https.example/logo.png');
  out.badLogo = await act(owner, 'button:has-text("Save settings")');
  await owner.goto(B + '/app/settings?tab=branding');
  await owner.fill('input[name=name]', 'Northside Grappling');
  await owner.fill('input[name=brand_color]', '#0f766e');
  await owner.fill('input[name=logo_url]', '');
  out.saveBranding = await act(owner, 'button:has-text("Save settings")');

  const p = await as('front_desk');
  await p.goto(B + '/login');
  await p.click('button:has-text("Front Desk")');
  await p.waitForURL(/\/app/);
  out.landsOnToday = p.url().replace(B, '');
  await p.goto(B + '/app/today');
  out.gymName = await p.locator('[data-gym-name]').textContent();
  out.initials = await p.locator('[data-today] [data-gym-initials]').textContent();
  out.heroColor = await p.locator('[data-hero]').evaluate((e) => getComputedStyle(e).backgroundColor);
  out.start = { total: await total(p), calls: await count(p, 'calls'), money: await count(p, 'money'), leads: await count(p, 'leads'), recovered: await p.locator('[data-recovered]').textContent() };
  await p.screenshot({ path: 'docs/screenshots/today.png', fullPage: true });

  // Missed call: Call back → Reached them. The call leaves the list.
  const firstCall = p.locator('[data-section=calls] [data-item]').first();
  await firstCall.locator('[data-act=callback]').click();
  out.callbackPanel = await firstCall.locator('[data-panel=callback]').isVisible();
  out.callback = await act(p, '[data-section=calls] [data-item] >> nth=0 >> button[value=reached]');
  out.callsAfter = await count(p, 'calls');

  // Missed call: Text. Recorded in the conversation; stays on the list as tried.
  if (out.callsAfter) {
    const c = p.locator('[data-section=calls] [data-item]').first();
    await c.locator('[data-act=text]').click();
    out.callText = await act(p, '[data-section=calls] [data-panel=text] button:has-text("Send text")');
  }

  // Money: Text (recorded, not sent), then They paid in part, then the rest.
  const firstDebt = () => p.locator('[data-section=money] [data-item]').first();
  const debtName = (await firstDebt().locator('a').first().textContent()).trim();
  await firstDebt().locator('[data-act=text]').click();
  out.billingText = await act(p, '[data-section=money] [data-panel=text] button:has-text("Send text")');
  await firstDebt().locator('[data-act=paid]').click();
  const owed = await firstDebt().locator('[data-panel=paid] input[name=amount]').inputValue();
  await firstDebt().locator('[data-panel=paid] input[name=amount]').fill('10.00');
  await firstDebt().locator('[data-panel=paid] select[name=via]').selectOption('cash');
  out.partPaid = await act(p, '[data-section=money] [data-panel=paid] button:has-text("Record payment")');
  out.stillListed = await p.locator(`[data-section=money] [data-item]:has-text("${debtName}")`).count();
  const d2 = p.locator(`[data-section=money] [data-item]:has-text("${debtName}")`);
  await d2.locator('[data-act=paid]').click();
  out.restPrefilled = await d2.locator('[data-panel=paid] input[name=amount]').inputValue();
  out.fullPaid = await act(p, `[data-section=money] [data-item]:has-text("${debtName}") [data-panel=paid] button:has-text("Record payment")`);
  out.debtGone = (await p.locator(`[data-section=money] [data-item]:has-text("${debtName}")`).count()) === 0;
  out.owedWas = owed;
  out.recoveredAfter = await p.locator('[data-recovered]').textContent();

  // Leads: Text, Book trial, Log call.
  const lead = () => p.locator('[data-section=leads] [data-item]').first();
  await lead().locator('[data-act=text]').click();
  out.leadText = await act(p, '[data-section=leads] [data-panel=text] button:has-text("Send text")');
  const named = p.locator('[data-section=leads] [data-item]:not(:has-text("Unknown caller"))').first();
  const trialName = (await named.locator('a').first().textContent()).trim();
  await named.locator('[data-act=trial]').click();
  await named.locator('[data-panel=trial] select[name=sessionId]').selectOption({ index: 1 });
  out.trial = await act(p, '[data-section=leads] [data-panel=trial] button:has-text("Book trial")');
  out.trialLeadGone = (await p.locator(`[data-section=leads] [data-item]:has-text("${trialName}")`).count()) === 0;
  const before = await count(p, 'leads');
  await lead().locator('[data-act=called]').click();
  out.logCall = await act(p, '[data-section=leads] [data-panel=called] button[value=reached]');
  out.leadsAfterCall = `${before} → ${await count(p, 'leads')}`;
  out.end = { total: await total(p), calls: await count(p, 'calls'), money: await count(p, 'money'), leads: await count(p, 'leads') };
  out.overflow = await p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  await p.screenshot({ path: 'docs/screenshots/today-after.png', fullPage: true });

  // A coach sees no lists to work.
  const coach = await as('coach');
  await coach.goto(B + '/app/today');
  out.coachSections = await coach.locator('[data-section]').count();

  console.log(JSON.stringify(out, null, 2));
  await b.close();
})().catch((e) => { console.error(e); process.exit(1); });
