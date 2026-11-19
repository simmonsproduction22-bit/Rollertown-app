// Demo-mode browser check for the sequence editor.
// Run: npm run build && npx next start, then BASE_URL=http://localhost:3000 node tests/e2e/automations.cjs
const { chromium } = require('playwright');
const B = process.env.BASE_URL ?? 'http://localhost:3000';
const flash = (p) => p.evaluate(() => document.querySelector('[role=status],[role=alert]')?.textContent ?? '');
const act = async (p, sel) => {
  await p.click(sel);
  await p.waitForFunction(() => /[?&](msg|err)=/.test(location.search) && (document.querySelector('[role=status],[role=alert]')?.textContent ?? '') !== '', null, { timeout: 15000 });
  await p.waitForLoadState('networkidle');
  return flash(p);
};
const editHref = (p) => p.getAttribute('a[data-sequence="Kids class leads"]', 'href');
(async () => {
  const b = await chromium.launch();
  const as = async (role) => { const c = await b.newContext({ viewport: { width: 1280, height: 900 } }); await c.addCookies([{ name: 'gp_demo_role', value: role, url: B }]); return c.newPage(); };
  const out = {};
  const owner = await as('owner');
  await owner.goto(B + '/app/messages?tab=automations');
  out.unwiredWarning = await owner.locator('text=Nothing in the app starts this trigger yet').count();
  await owner.click('text=New sequence');
  await owner.waitForSelector('#automation-editor');
  const err = async () => ((await owner.locator('[data-editor-error]').count()) ? owner.locator('[data-editor-error]').textContent() : '');
  await owner.fill('#automation-editor input[name=name]', 'Kids class leads');
  await owner.fill('textarea[name=step_0_template]', 'Hi {{first_name}}, thanks for asking about kids classes at {{gym_name}}!');
  out.noStopLive = await err();
  await owner.fill('textarea[name=step_0_template]', 'Hi {{first_name}}, thanks for asking about kids classes at {{gym_name}}! Reply STOP to opt out.');
  await owner.fill('input[name=step_1_delay]', '2'); await owner.selectOption('select[name=step_1_unit]', 'days'); await owner.selectOption('select[name=step_1_channel]', 'email');
  await owner.fill('textarea[name=step_1_template]', 'Hi {{frist_name}}, here is the kids schedule: {{link}}');
  out.typoLive = await err();
  // The server checks too, and an error keeps what was typed.
  await owner.click('button:has-text("Save sequence")');
  await owner.waitForTimeout(1500);
  out.serverKeptInput = await owner.locator('textarea[name=step_0_template]').inputValue();
  out.stillOnEditor = await owner.locator('#automation-editor').count();
  out.nameKept = await owner.locator('#automation-editor input[name=name]').inputValue();
  out.serverError = await err();
  await owner.fill('textarea[name=step_1_template]', 'Hi {{first_name}}, here is the kids schedule: {{link}}');
  out.noErrorWhenFixed = await owner.locator('[data-editor-error]').count();
  out.saved = await act(owner, 'button:has-text("Save sequence")');
  out.cardText = (await owner.locator('text=Kids class leads').count()) > 0 ? (await owner.locator('text=day 2 · email').count()) : 0;
  await owner.screenshot({ path: 'docs/screenshots/automations.png', fullPage: false });
  // Edit: drop step 2, then delete (never run, so it really goes).
  await owner.goto(B + await editHref(owner));
  await owner.fill('textarea[name=step_1_template]', '');
  out.edited = await act(owner, 'button:has-text("Save sequence")');
  await owner.goto(B + await editHref(owner));
  out.steps = await owner.locator('textarea[name=step_1_template]').inputValue();
  out.deleted = await act(owner, 'button:has-text("Delete")');
  out.goneAfterDelete = await owner.locator('text=Kids class leads').count();
  // Front desk sees sequences but can't edit them.
  const desk = await as('front_desk');
  await desk.goto(B + '/app/messages?tab=automations&edit=new');
  out.deskEditor = await desk.locator('#automation-editor').count();
  out.deskNewButton = await desk.locator('text=New sequence').count();
  console.log(JSON.stringify(out, null, 1));
  const ok = out.unwiredWarning >= 1 && /opt out/.test(out.noStopLive) && /unknown placeholder \{\{frist_name\}\}/.test(out.typoLive) && /Reply STOP/.test(out.serverKeptInput) && out.stillOnEditor === 1 && out.nameKept === 'Kids class leads' && /frist_name/.test(out.serverError) && out.noErrorWhenFixed === 0 && /saved/.test(out.saved) && out.cardText >= 1 && /saved/.test(out.edited) && out.steps === '' && /deleted/.test(out.deleted) && out.goneAfterDelete === 0 && out.deskEditor === 0 && out.deskNewButton === 0;
  await b.close();
  process.exit(ok ? 0 : 1);
})();
