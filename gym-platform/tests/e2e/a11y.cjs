// Automated accessibility audit (axe-core, WCAG 2.1 A + AA) of the main pages
// at phone size, in the dark and light themes. Fails on any serious or
// critical finding. Set A11Y_REPORT=1 to list everything without failing.
// Run: npm run build && npm run e2e a11y
const { chromium } = require('playwright');
const axe = require('axe-core');
const PAGES = [
  ['public', null, '/g/fortis-mma'], ['login', null, '/login'],
  ['today', 'front_desk', '/app/today'], ['dashboard', 'owner', '/app'], ['members', 'owner', '/app/members'],
  ['schedule', 'owner', '/app/schedule'], ['payments', 'owner', '/app/payments'], ['leads', 'front_desk', '/app/leads'],
  ['settings-roles', 'owner', '/app/settings?tab=roles'], ['settings-branding', 'owner', '/app/settings?tab=branding'],
  ['kiosk', 'front_desk', '/kiosk'], ['member-home', 'member', '/m'], ['member-book', 'member', '/m/book'], ['member-pay', 'member', '/m/pay'],
];
(async () => {
  const B = process.env.BASE_URL ?? 'http://localhost:3000';
  const themes = (process.env.A11Y_THEMES ?? 'dark,light').split(',');
  const b = await chromium.launch();
  let bad = 0; const summary = {};
  for (const theme of themes) for (const [name, role, path] of PAGES) {
    const c = await b.newContext({ viewport: { width: 390, height: 844 } });
    const cookies = [{ name: 'gp_theme', value: theme, url: B }];
    if (role) cookies.push({ name: 'gp_demo_role', value: role, url: B });
    await c.addCookies(cookies);
    const p = await c.newPage();
    await p.goto(B + path); await p.waitForLoadState('networkidle');
    await p.addScriptTag({ content: axe.source });
    const r = await p.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } }));
    const hits = r.violations.filter((v) => ['serious', 'critical'].includes(v.impact));
    summary[`${theme}:${name}`] = hits.length;
    for (const v of hits) {
      bad++;
      console.log(`[${theme}] ${name} ${path}: ${v.id} (${v.impact}) x${v.nodes.length}: ${v.help}`);
      for (const n of v.nodes.slice(0, 3)) console.log(`    ${n.target.join(' ')}  ${(n.any[0]?.message ?? n.failureSummary ?? '').slice(0, 160)}`);
    }
    await c.close();
  }
  // The theme switch: steps Dark → Light → Match device, and the choice survives a reload.
  {
    const c = await b.newContext({ viewport: { width: 390, height: 844 } });
    await c.addCookies([{ name: 'gp_demo_role', value: 'member', url: B }]);
    const p = await c.newPage();
    await p.goto(B + '/m');
    const bg = () => p.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const dark = await bg();
    await p.locator('[data-theme-switch]').click();
    const light = await bg();
    await p.reload();
    const afterReload = await p.evaluate(() => document.documentElement.getAttribute('data-theme'));
    summary.themeSwitch = { dark, light, afterReload };
    if (dark === light || afterReload !== 'light') { console.error('theme switch failed: ' + JSON.stringify(summary.themeSwitch)); process.exit(1); }
    if (process.env.SHOT_DIR) { await p.screenshot({ path: process.env.SHOT_DIR + '/iron-member-light.png' }); await c.addCookies([{ name: 'gp_demo_role', value: 'front_desk', url: B }]); await p.goto(B + '/app/today'); await p.screenshot({ path: process.env.SHOT_DIR + '/iron-today-light.png' }); }
    await c.close();
  }
  await b.close();
  console.log(JSON.stringify(summary));
  if (bad && !process.env.A11Y_REPORT) { console.error(`${bad} serious or critical accessibility findings`); process.exit(1); }
})().catch((e) => { console.error(e.message); process.exit(1); });
