// Demo-mode browser test for Settings → Roles: change a role, limit locations,
// remove someone, and the owner-only rules. Phone size, sample data only.
// Run: npm run build && npm run e2e team
const { chromium } = require('playwright');
const U = { owner: 'd0000000-0000-4000-8000-0000000000a1', manager: 'd0000000-0000-4000-8000-0000000000a2', desk: 'd0000000-0000-4000-8000-0000000000a3', head: 'd0000000-0000-4000-8000-0000000000a4' };
(async () => {
  const B = process.env.BASE_URL ?? 'http://localhost:3000';
  const b = await chromium.launch();
  const c = await b.newContext({ viewport: { width: 390, height: 844 } });
  const p = await c.newPage();
  const out = {}; const fail = (m) => { throw new Error(m); };
  const flash = async () => (await p.locator('[role=status]').first().textContent().catch(() => '')) ?? '';
  const act = async (loc) => { const before = p.url(); await loc.click(); await p.waitForURL((u) => u.toString() !== before); await p.waitForLoadState('networkidle'); };
  const row = (id) => p.locator(`[data-team-row="${id}"]`);
  const go = async (role) => { await c.clearCookies(); await c.addCookies([{ name: 'gp_demo_role', value: role, url: B }]); await p.goto(B + '/app/settings?tab=roles'); };

  await go('owner');
  out.ownRowLocked = (await row(U.owner).locator('select[name=role]').count()) === 0;
  if (!out.ownRowLocked) fail('owner can edit their own row');
  out.noSideScroll = await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  if (!out.noSideScroll) fail('team screen scrolls sideways on a phone');

  // Change front desk → manager.
  await row(U.desk).locator('select[name=role]').selectOption('manager');
  await act(row(U.desk).locator('button:has-text("Change")'));
  out.roleChanged = await flash();
  if (!/Role changed to Manager/.test(out.roleChanged)) fail('role change: ' + out.roleChanged);
  if ((await row(U.desk).getAttribute('data-role')) !== 'manager') fail('row did not update');

  // A coach role without a coach profile is refused.
  await row(U.desk).locator('select[name=role]').selectOption('coach');
  await act(row(U.desk).locator('button:has-text("Change")'));
  out.coachRefused = await flash();
  if (!/coach profile/.test(out.coachRefused)) fail('coach without profile: ' + out.coachRefused);

  // Limit to one location.
  await row(U.desk).locator('summary:has-text("Locations")').click();
  await row(U.desk).locator('input[name=locationIds]').first().uncheck();
  await act(row(U.desk).locator('button:has-text("Save locations")'));
  out.locations = await flash();
  if (!/Limited to 1 location/.test(out.locations)) fail('locations: ' + out.locations);
  out.locationsShown = await row(U.desk).locator('[data-team-locations]').textContent();
  if (/All locations/.test(out.locationsShown)) fail('locations label did not update');

  // Remove the head coach.
  await row(U.head).locator('summary:has-text("Remove from team")').click();
  await row(U.head).locator('input[name=confirm]').check();
  await act(row(U.head).locator('button:has-text("Remove")'));
  out.removed = await flash();
  if (!/Removed from the team/.test(out.removed)) fail('remove: ' + out.removed);
  if (await row(U.head).count()) fail('removed person still listed');

  // A manager can't edit the owner and isn't offered the Owner role.
  await go('manager');
  out.managerCantEditOwner = (await row(U.owner).locator('select[name=role]').count()) === 0;
  if (!out.managerCantEditOwner) fail('manager can edit owner');
  out.managerOwnerOption = await row(U.desk).locator('select[name=role] option[value=owner]').count();
  if (out.managerOwnerOption !== 0) fail('manager is offered the Owner role');

  // Front desk can't open the team screen at all.
  await go('front_desk');
  out.deskBlocked = /forbidden|login/.test(p.url());
  if (!out.deskBlocked) fail('front desk reached settings: ' + p.url());

  console.log(JSON.stringify(out, null, 1));
  await b.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
