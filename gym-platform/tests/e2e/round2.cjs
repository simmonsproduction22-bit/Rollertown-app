// Demo-mode browser checks for round 2: Simple dashboard, alumni tab, payouts,
// plan editor, card migration Start flow, and public-page Buy (stub charge).
// Run: npm run build && npx next start, then BASE_URL=http://localhost:3000 node tests/e2e/round2.cjs
const { chromium } = require('playwright');
const B = process.env.BASE_URL ?? 'http://localhost:3000';
const status = (p) => p.locator('[role=status],[role=alert]').first().textContent({ timeout: 5000 }).catch(() => 'none');
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage();
  const out = {};
  await p.context().addCookies([{ name: 'gp_demo_role', value: 'owner', url: B }]);

  await p.goto(B + '/app');
  out.dashboard = (await p.getByText('Paying members').first().isVisible()) ? 'Simple view shown' : 'missing';

  await p.goto(B + '/app/members?tab=alumni');
  out.alumniRows = await p.locator('tbody tr').count();

  await p.goto(B + '/app/payouts');
  out.payouts = (await p.locator('h1').first().textContent())?.trim();

  // Plan editor: live preview, then create
  await p.goto(B + '/app/settings?tab=memberships&plan=new#editor');
  await p.fill('input[name=name]', 'E2E Unlimited');
  await p.fill('input[name=price]', '129');
  await p.fill('input[name=signupFee]', '25');
  out.preview = (await p.locator('aside[aria-live]').textContent())?.includes('$154.00') ? 'first charge $154.00 shown live' : 'preview mismatch';
  await p.click('button:has-text("Create plan")');
  await p.waitForLoadState('networkidle');
  out.planSaved = await status(p);

  // Card migration: retire the seeded one, then start a new one
  await p.goto(B + '/app/import?tab=cards');
  await p.locator('summary:has-text("didn\'t work")').click();
  await p.fill('input[name=note]', 'e2e: retry with a new processor');
  await p.click('button:has-text("Mark failed")');
  await p.getByText('Marked as failed.').waitFor();
  await p.selectOption('select[name=source]', 'zen_planner');
  await p.click('button:has-text("Start migration")');
  await p.getByText('Send the request letter below').waitFor();
  out.migrationStart = await status(p);
  out.letter = (await p.locator('#migration-letter').inputValue()).split('\n')[0];
  await p.click('button:has-text("I\'ve sent the letter")');
  await p.getByText('Marked as requested.').waitFor();
  out.migrationStep = await status(p);

  // Public page Buy (demo stub)
  await p.context().clearCookies();
  await p.goto(B + '/g/fortis-mma');
  await p.locator('li:has-text("E2E Unlimited") button:has-text("Buy")').click();
  const form = p.locator('li:has-text("E2E Unlimited") form');
  await form.locator('input[name=name]').fill('Robin Buyer');
  await form.locator('input[name=email]').fill('robin.buyer@example.com');
  await form.locator('button:has-text("Continue")').click();
  out.publicBuy = await p.locator('li:has-text("E2E Unlimited") [role=status]').textContent({ timeout: 10000 }).catch(() => 'none');
  await p.setViewportSize({ width: 390, height: 844 });
  await p.screenshot({ path: 'docs/screenshots/public-buy-demo.png' });

  console.log(JSON.stringify(out, null, 2));
  await b.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
