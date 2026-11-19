// Demo-mode browser checks for payment recovery: the Failed tab (failed vs
// overdue, filters), the member contact page (send with sending OFF, so nothing
// leaves the server), logging a call, follow-up, templates, integrations,
// manual sync, and front-desk vs coach access.
// Run: npm run build && npx next start (OUTREACH_SEND_ENABLED unset), then
//      BASE_URL=http://localhost:3000 node tests/e2e/billing.cjs
const { chromium } = require('playwright');
const B = process.env.BASE_URL ?? 'http://localhost:3000';
const flash = (p) => p.evaluate(() => document.querySelector('[role=status],[role=alert]')?.textContent ?? '');
/** Click a button that submits a server action, wait for the redirect's new flash message, return it. */
const act = async (p, sel) => {
  const before = await flash(p);
  const url = p.url();
  await p.click(sel);
  // Done when the URL has a new msg/err and its flash is on screen.
  await p.waitForFunction(([b, u]) => { const t = document.querySelector('[role=status],[role=alert]')?.textContent ?? ''; return /[?&](msg|err)=/.test(location.search) && t !== '' && (t !== b || location.href !== u); }, [before, url], { timeout: 15000 });
  await p.waitForLoadState('networkidle');
  return flash(p);
};
(async () => {
  const b = await chromium.launch();
  const out = {};
  const as = async (role) => { const ctx = await b.newContext(); await ctx.addCookies([{ name: 'gp_demo_role', value: role, url: B }]); return ctx.newPage(); };

  const desk = await as('front_desk');
  await desk.goto(B + '/app/payments?tab=failed');
  out.failedTab = (await desk.locator('text=/failed payment/i').first().textContent())?.trim();
  out.rows = await desk.locator('tbody tr').count();
  await desk.selectOption('select[name=kind]', 'overdue_balance');
  await desk.click('button:has-text("Filter")');
  await desk.waitForLoadState('networkidle');
  out.overdueFilterRows = await desk.locator('tbody tr:not(:has-text("No billing issues"))').count();
  await desk.goto(B + '/app/payments?tab=failed');
  await desk.locator('tbody a:has-text("Contact")').first().click();
  await desk.waitForLoadState('networkidle');
  out.sendingOffBanner = await desk.getByText('Sending is turned off on this server').first().isVisible();
  const body = await desk.locator('textarea[name=body]').first().inputValue();
  out.smsPrefilled = body && !/\{[a-z_]+\}/.test(body) ? 'filled, no raw placeholders' : `bad: ${body}`;
  out.sendResult = await act(desk, 'button:has-text("Send text message")');
  await desk.fill('textarea[name=note]', 'e2e: called, will pay Friday');
  out.logResult = await act(desk, 'button:has-text("Log contact")');
  out.historyRows = await desk.locator('text=Contact history').locator('..').locator('..').locator('tbody tr').count();
  await desk.selectOption('select[name=followup]', 'promised_to_pay');
  out.followup = await act(desk, 'button:has-text("Save follow-up")');
  await desk.goto(B + '/app/settings?tab=integrations');
  out.deskSettings = desk.url().includes('/forbidden') || (await desk.getByText(/not allowed|forbidden/i).count()) > 0 ? 'blocked' : `NOT blocked: ${desk.url()}`;

  const coach = await as('coach');
  await coach.goto(B + '/app/payments?tab=failed');
  out.coachPayments = coach.url().includes('/forbidden') || (await coach.getByText(/not allowed|forbidden/i).count()) > 0 ? 'blocked' : `NOT blocked: ${coach.url()}`;

  const owner = await as('owner');
  await owner.goto(B + '/app/settings?tab=templates');
  out.templates = await owner.locator('tbody tr').count();
  await owner.goto(B + '/app/settings?tab=templates&tpl=new#tpl');
  await owner.fill('input[name=name]', 'E2E typo');
  await owner.fill('textarea[name=body]', 'Hi {firstname}');
  out.badTemplate = await act(owner, 'button:has-text("Save template")');
  await owner.goto(B + '/app/settings?tab=integrations');
  out.liveOption = await owner.locator('option[value=live]').getAttribute('disabled') !== null ? 'live disabled (unverified)' : 'live enabled';
  out.checksUnverified = await owner.getByText('not yet').count();
  out.internalSync = await act(owner, 'button:has-text("Sync this app")');
  await owner.selectOption('select[name=sync_mode]', 'dry_run');
  out.saveConnection = await act(owner, 'button:has-text("Save")');
  out.mindbodyDryRunWithoutCreds = await act(owner, 'button:has-text("Sync Mindbody")');
  await owner.screenshot({ path: 'docs/screenshots/settings-integrations.png', fullPage: true });
  await owner.goto(B + '/app/payments?tab=failed');
  await owner.screenshot({ path: 'docs/screenshots/payments-failed.png', fullPage: true });
  await owner.locator('tbody a:has-text("Contact")').first().click();
  await owner.waitForLoadState('networkidle');
  await owner.screenshot({ path: 'docs/screenshots/billing-issue.png', fullPage: true });

  // Recording payments. Desk adds a member who owes money by hand, takes part, then the rest.
  await desk.goto(B + '/app/payments?tab=failed');
  out.summaryShown = await desk.locator('[data-recovery-summary]').count();
  await desk.click('[data-add-issue] summary');
  await desk.selectOption('[data-add-issue] select[name=memberId]', { index: 1 });
  await desk.fill('[data-add-issue] input[name=amount]', '$150');
  await desk.fill('[data-add-issue] input[name=detail]', 'e2e November dues');
  out.addIssue = await act(desk, '[data-add-issue] button:has-text("Add")');
  await desk.goto(B + '/app/payments?tab=failed&source=manual');
  await desk.locator('tbody tr:has-text("Entered by staff") a:has-text("Contact")').first().click();
  await desk.waitForLoadState('networkidle');
  await desk.fill('[data-record-payment] input[name=amount]', 'abc');
  out.badAmount = await act(desk, '[data-record-payment] button');
  await desk.fill('[data-record-payment] input[name=amount]', '50');
  await desk.selectOption('[data-record-payment] select[name=via]', 'cash');
  out.partPayment = await act(desk, '[data-record-payment] button');
  out.paidSoFar = await desk.locator('[data-paid-so-far]').textContent();
  out.restPrefilled = await desk.inputValue('[data-record-payment] input[name=amount]');
  out.deskSeesNoWaive = await desk.locator('[data-waive]').count();
  out.deskSeesNoReverse = await desk.locator('button:has-text("Reverse")').count();
  const issueUrl = desk.url().split('?')[0];
  out.fullPayment = await act(desk, '[data-record-payment] button');
  out.statusAfter = await desk.locator('dd:has-text("Paid")').first().textContent();
  // Owner reverses the second payment (recorded by mistake): open again with $100 owed.
  await owner.goto(issueUrl);
  await owner.locator('form:has(button:has-text("Reverse")) input[name=reason]').first().fill('e2e: card was declined');
  out.reversed = await act(owner, 'button:has-text("Reverse")');
  // Then closes it without payment.
  await owner.fill('[data-waive] input[name=reason]', 'e2e: member moved away');
  out.waived = await act(owner, '[data-waive] button');
  await owner.goto(B + '/app/payments?tab=failed');
  out.recoveredStat = await owner.locator('[data-recovery-summary] > div').nth(1).innerText();
  await owner.screenshot({ path: 'docs/screenshots/payments-failed.png', fullPage: true });
  await owner.goto(issueUrl);
  await owner.screenshot({ path: 'docs/screenshots/billing-issue-payments.png', fullPage: true });

  // Owner downloads the recorded payments for the books; front desk can't.
  await owner.goto(B + '/app/payments?tab=failed');
  out.exportForm = await owner.locator('[data-export-recovered]').count();
  const csv = await owner.request.get(B + '/api/payments/recovered?from=2000-01-01&to=2100-01-01');
  const csvText = await csv.text();
  out.csvStatus = csv.status();
  out.csvRows = csvText.trim().split(/\r?\n/).length - 1;
  out.csvHasReversal = csvText.includes(',Reversal,');
  out.csvBadRange = (await owner.request.get(B + '/api/payments/recovered?from=2026-12-01&to=2026-01-01')).status();
  out.deskCsv = (await desk.request.get(B + '/api/payments/recovered?from=2000-01-01&to=2100-01-01')).status();
  await desk.goto(B + '/app/payments?tab=failed');
  out.deskSeesExport = await desk.locator('[data-export-recovered]').count();

  // The member's profile shows what they owe, for whoever has them at the desk.
  await desk.goto(B + '/app/payments?tab=failed');
  await desk.locator('tbody a:has-text("Contact")').first().click();
  await desk.waitForLoadState('networkidle');
  await desk.click('a:has-text("Member profile")');
  await desk.waitForLoadState('networkidle');
  out.profileOwes = (await desk.locator('[data-member-owes] b').textContent()) ?? 'missing';
  const coachProfile = await as('coach');
  await coachProfile.goto(desk.url());
  out.coachSeesOwed = await coachProfile.locator('[data-member-owes]').count();

  // Card retry schedule (Settings → Policies).
  await owner.goto(B + '/app/settings?tab=policies');
  out.retryDaysDefault = await owner.inputValue('input[name=retry_days]');
  await owner.fill('input[name=retry_days]', '3, 1');
  out.retryDaysBad = await act(owner, 'button:has-text("Save settings")');
  await owner.goto(B + '/app/settings?tab=policies');
  await owner.fill('input[name=retry_days]', '2, 4, 6');
  out.retryDaysSaved = await act(owner, 'button:has-text("Save settings")');
  out.retryDaysAfter = await owner.inputValue('input[name=retry_days]');

  console.log(JSON.stringify(out, null, 2));
  await b.close();
})().catch((e) => { console.error(e); process.exit(1); });
