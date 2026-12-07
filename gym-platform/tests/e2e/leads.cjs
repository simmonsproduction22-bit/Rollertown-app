// Demo-mode browser check for missed calls and lead follow-up. Posts to the
// call/SMS webhooks the way Twilio would (demo mode accepts unsigned requests).
// Run: npm run build && npx next start, then BASE_URL=http://localhost:3000 node tests/e2e/leads.cjs
const { chromium } = require('playwright');
const B = process.env.BASE_URL ?? 'http://localhost:3000';
const flash = (p) => p.evaluate(() => document.querySelector('[role=status],[role=alert]')?.textContent ?? '');
const act = async (p, sel) => {
  const before = await flash(p); const url = p.url();
  await p.click(sel);
  await p.waitForFunction(([b, u]) => { const t = document.querySelector('[role=status],[role=alert]')?.textContent ?? ''; return /[?&](msg|err)=/.test(location.search) && t !== '' && (t !== b || location.href !== u); }, [before, url], { timeout: 15000 });
  await p.waitForLoadState('networkidle');
  return flash(p);
};
// A save that fails shows its error in the form and keeps what was typed.
const formErr = async (p, sel) => { await p.click(sel); await p.waitForSelector('[data-form-error]', { timeout: 15000 }); await p.waitForTimeout(200); return p.locator('[data-form-error]').first().textContent(); };
const post = async (path, form) => { const r = await fetch(B + path, { method: 'POST', body: new URLSearchParams(form) }); return { status: r.status, body: await r.text() }; };
(async () => {
  const b = await chromium.launch();
  const out = {};
  const as = async (role) => { const ctx = await b.newContext(); await ctx.addCookies([{ name: 'gp_demo_role', value: role, url: B }]); return ctx.newPage(); };

  // Twilio: a call rings the forwarding number, nobody answers.
  const incoming = await post('/api/webhooks/voice?gym=fortis-mma', { CallSid: 'CAe2e1', From: '+15558675309', To: '+15555550100' });
  out.incomingTwiml = /<Dial timeout="20" action="[^"]+\/api\/webhooks\/voice\/after-dial\?gym=fortis-mma"/.test(incoming.body);
  const after = await post('/api/webhooks/voice/after-dial?gym=fortis-mma', { CallSid: 'CAe2e1', From: '+15558675309', To: '+15555550100', DialCallStatus: 'no-answer' });
  out.afterDial = after.body.includes('<Say>') && after.body.includes('<Hangup/>');
  await post('/api/webhooks/voice/after-dial?gym=fortis-mma', { CallSid: 'CAe2e1', From: '+15558675309', To: '+15555550100', DialCallStatus: 'no-answer' }); // Twilio retry
  // The caller leaves a voicemail; a link that isn't Twilio's is refused politely.
  const rec = `https://api.twilio.com/2010-04-01/Accounts/AC${'1'.repeat(32)}/Recordings/RE${'2'.repeat(32)}`;
  out.voicemailForged = (await post('/api/webhooks/voice/voicemail?gym=fortis-mma', { CallSid: 'CAe2e1', To: '+15555550100', RecordingUrl: 'https://evil.example.com/x', RecordingDuration: '9' })).body.includes('Goodbye');
  out.voicemailSaved = (await post('/api/webhooks/voice/voicemail?gym=fortis-mma', { CallSid: 'CAe2e1', To: '+15555550100', RecordingUrl: rec, RecordingDuration: '21' })).body.includes('we got your message');

  const desk = await as('front_desk');
  await desk.goto(B + '/app');
  out.dashboard = (await desk.locator('a[href="/app/messages?tab=calls"]').first().textContent())?.trim();
  await desk.goto(B + '/app/messages?tab=calls');
  out.webhookCallListed = await desk.locator('tbody tr:has-text("(555) 867-5309")').count();
  out.voicemailRow = await desk.locator('tbody tr:has-text("(555) 867-5309") [data-voicemail]').first().textContent();
  out.voicemailPlayAnon = (await fetch(B + '/api/voicemail/x')).status;
  out.webhookTextBack = (await desk.locator('tbody tr:has-text("(555) 867-5309") td:nth-child(3)').first().textContent())?.trim();
  await desk.fill('input[name=phone]', '(555) 444-1212'); await desk.fill('input[name=firstName]', 'Pia'); await desk.fill('form:has(input[name=phone]) input[name=notes]', 'Asked about kids BJJ');
  out.logMissed = await act(desk, 'button:has-text("Log missed call")');
  const row = desk.locator('tbody tr:has-text("Pia")').first();
  await row.locator('select[name=outcome]').selectOption('voicemail');
  out.callbackVoicemail = await act(desk, 'tbody tr:has-text("Pia") button:has-text("Save")');
  await desk.locator('tbody tr:has-text("Pia")').first().locator('select[name=outcome]').selectOption('reached');
  out.callbackReached = await act(desk, 'tbody tr:has-text("Pia") button:has-text("Save")');
  out.piaStillOpen = await desk.locator('table').first().locator('tbody tr:has-text("Pia")').count();
  await desk.screenshot({ path: 'docs/screenshots/missed-calls.png', fullPage: true });

  await desk.goto(B + '/app/messages?tab=followup');
  out.todoReasons = await desk.locator('tbody tr td:nth-child(2)').allTextContents();
  await desk.screenshot({ path: 'docs/screenshots/leads-todo.png', fullPage: true });
  await desk.locator('tbody tr:has-text("867-5309") a').first().click();
  await desk.waitForLoadState('networkidle');
  out.leadTitle = (await desk.locator('h1').textContent())?.trim();
  await desk.fill('form:has(input[name=firstName]) input[name=firstName]', 'Sam');
  out.saveDetails = await act(desk, 'button:has-text("Save")');
  out.lostNoReason = await (async () => { await desk.selectOption('select[name=stage]', 'lost'); return act(desk, 'button:has-text("Update stage")'); })();
  await desk.selectOption('select[name=kind]', 'call'); await desk.selectOption('select[name=outcome]', 'no_answer'); await desk.fill('textarea[name=body]', 'Rang twice');
  out.logCall = await act(desk, 'button:has-text("Log it")');
  out.historyHasCall = await desk.locator('li:has-text("Rang twice")').count();
  // Logging the call picked the lead up; hand it to the manager.
  out.autoAssigned = await desk.locator('text=With Jordan Lee').count();
  await desk.selectOption('select[name=userId]', { label: 'Sam Whitaker' });
  out.assigned = await act(desk, 'button:has-text("Assign")');
  out.assignedInHistory = await desk.locator('li:has-text("Assigned to Sam Whitaker")').count();
  const leadUrl = desk.url().split('?')[0];
  await desk.goto(B + '/app/messages?tab=followup&who=unassigned');
  out.unassignedWith = [...new Set(await desk.locator('tbody tr td:nth-child(5)').allTextContents())];
  await desk.goto(B + '/app/messages?tab=followup&who=mine');
  out.mineWith = [...new Set(await desk.locator('tbody tr td:nth-child(5)').allTextContents())];
  out.mineEmpty = await desk.locator("text=Nothing of yours waiting.").count();
  await desk.goto(leadUrl);
  // Book them into a trial class while on the phone.
  await desk.selectOption('select[name=sessionId]', { index: 1 });
  out.trialBooked = await act(desk, 'button:has-text("Book trial")');
  out.trialStage = await desk.locator('text=Trial booked').first().count();
  out.trialInHistory = await desk.locator('li:has-text("Booked a trial:")').count();
  out.changeTrialCard = await desk.locator('h2:has-text("Change their trial class")').count();
  await desk.screenshot({ path: 'docs/screenshots/lead-page.png', fullPage: true });

  out.statusCallback = (await post('/api/webhooks/sms/status?gym=fortis-mma', { MessageSid: 'SMunknown', MessageStatus: 'undelivered', ErrorCode: '30006', From: '+15555550100' })).status;
  // The gym's own number routes to it; ?gym= naming another gym is refused.
  out.numberRoutes = (await post('/api/webhooks/sms', { From: '+15558670001', To: '+15555550100', Body: 'hi' })).status;
  out.numberCrossed = (await post('/api/webhooks/sms?gym=some-other-gym', { From: '+15558670001', To: '+15555550100', Body: 'hi' })).status;
  // The caller texts STOP: no more texts to them, from anywhere.
  const stop = await post('/api/webhooks/sms?gym=fortis-mma', { From: '+15558675309', Body: 'STOP' });
  out.smsWebhook = stop.status;
  await desk.reload(); await desk.waitForLoadState('networkidle');
  out.optedOutBadge = await desk.locator('text=Opted out of texts (STOP)').count();
  out.textFormHidden = await desk.locator('button:has-text("Send text")').count();

  // Inbox: opening a thread clears its unread count.
  await desk.goto(B + '/app/messages');
  const unread = desk.locator('ul li a:has(span:text-matches("^[0-9]+$"))');
  const before = await unread.count();
  if (before) { await unread.first().click(); await desk.waitForLoadState('networkidle'); }
  out.unreadThreads = { before, after: await desk.locator('ul li a:has(span:text-matches("^[0-9]+$"))').count() };

  const coach = await as('coach');
  await coach.goto(B + '/app/messages');
  out.coachTabs = await coach.locator('nav[aria-label=Sections] a').allTextContents();
  const r = await coach.goto(B + '/app/leads/00000000-0000-0000-0000-000000000000');
  out.coachLeadPage = coach.url().includes('forbidden') || (r && r.status() >= 400) ? 'blocked' : 'OPEN';

  const owner = await as('owner');
  await owner.goto(B + '/app/messages?tab=calls');
  await owner.fill('textarea[name=text_back]', 'Hi from {gym_name}! Sorry we missed you.');
  await owner.fill('input[name=forward_to]', '(555) 555-0177');
  out.settingsNoStop = await formErr(owner, 'button:has-text("Save"):below(textarea[name=text_back])');
  out.settingsKept = [await owner.inputValue('textarea[name=text_back]'), await owner.inputValue('input[name=forward_to]')];
  await owner.fill('textarea[name=text_back]', 'Hi from {gym_name}! Sorry we missed you. Reply STOP to opt out.');
  // The after-hours message needs the opt-out line too.
  await owner.fill('textarea[name=text_back_after_hours]', 'We are closed, we will call you tomorrow.');
  out.afterHoursNoStop = await formErr(owner, 'button:has-text("Save"):below(textarea[name=text_back])');
  out.afterHoursKept = await owner.inputValue('textarea[name=text_back_after_hours]');
  await owner.fill('textarea[name=text_back_after_hours]', 'We are closed, we will call you tomorrow. Reply STOP to opt out.');
  await owner.check('input[name=voicemail_enabled]');
  out.settingsSaved = await act(owner, 'button:has-text("Save"):below(textarea[name=text_back])');
  await owner.reload();
  out.afterHoursSaved = await owner.inputValue('textarea[name=text_back_after_hours]');
  out.voicemailPrompt = (await post('/api/webhooks/voice/after-dial?gym=fortis-mma', { CallSid: 'CAe2e9', From: '+15558670009', To: '+15555550100', DialCallStatus: 'busy' })).body.includes('<Record action=');
  // Staff alerts: a bad phone is refused, then saved.
  await owner.fill('#staff-alerts input[name=alert_email]', 'desk@example.com');
  await owner.fill('#staff-alerts input[name=alert_phone]', '555-0199');
  await owner.uncheck('#staff-alerts input[name=reply]');
  out.alertsBadPhone = await formErr(owner, '#staff-alerts button');
  out.alertsKept = [await owner.inputValue('#staff-alerts input[name=alert_email]'), await owner.inputValue('#staff-alerts input[name=alert_phone]'), await owner.isChecked('#staff-alerts input[name=reply]')];
  await owner.check('#staff-alerts input[name=reply]');
  await owner.fill('#staff-alerts input[name=alert_phone]', '(555) 555-0199');
  await owner.selectOption('#staff-alerts select[name=waiting_minutes]', '15');
  out.alertsSaved = await act(owner, '#staff-alerts button');
  out.waitingSaved = await owner.inputValue('#staff-alerts select[name=waiting_minutes]');
  out.alertsPhoneShown = await owner.locator('#staff-alerts input[name=alert_phone]').inputValue();
  out.alertsSendOffNote = await owner.locator('#staff-alerts >> text=alerts are recorded but not sent').count();
  // Email unsubscribe link (demo mode signs with the dev fallback secret).
  await owner.goto(B + '/app/messages?tab=followup');
  const leadId = (await owner.locator('a[href^="/app/leads/"]').first().getAttribute('href')).split('/').pop();
  const sig = require('node:crypto').createHmac('sha256', process.env.WEBHOOK_SIGNING_SECRET || 'dev-only-unsubscribe-secret').update(`unsub.${leadId}`).digest('base64url').slice(0, 22);
  const anon = await b.newPage();
  await anon.goto(`${B}/u/${leadId}.${sig}`);
  out.unsubPageAsks = await anon.locator('button:has-text("Unsubscribe")').count();
  await anon.click('button:has-text("Unsubscribe")');
  await anon.waitForURL(/done=1/);
  out.unsubDone = (await anon.locator('[role=status]').textContent())?.includes("won't send automated emails");
  await anon.goto(`${B}/u/${leadId}.forged000000000000000`);
  out.unsubForged = await anon.locator('text=Link not valid').count();
  await owner.goto(`${B}/app/leads/${leadId}`);
  await owner.click('[aria-label="Saved replies"] button:has-text("Book a free trial")');
  out.replyFilled = await owner.locator('#lead-text').inputValue();
  out.unsubBadge = await owner.locator('text=Unsubscribed from emails').count();
  // Saved replies editor: a typo in a placeholder is refused.
  await owner.goto(B + '/app/messages?tab=automations');
  await owner.fill('input[name=reply_3_name]', 'Parking');
  await owner.fill('input[name=reply_3_body]', 'Hi {firstname}, park around back.');
  out.replyBad = await formErr(owner, '#saved-replies button');
  out.replyKept = await owner.inputValue('input[name=reply_3_body]');
  await owner.fill('input[name=reply_3_body]', 'Hi {first_name}, park around back.');
  out.replySaved = await act(owner, '#saved-replies button');
  // Pipeline search.
  await owner.goto(B + '/app/messages?tab=leads');
  out.pipelineOlderNote = await owner.locator('text=Joined and lost show the last 30 days').count();
  await owner.fill('input[name=q]', '555-6100');
  await owner.click('button:has-text("Search")');
  await owner.waitForSelector('[data-search-count]');
  out.pipelineSearch = await owner.locator('[data-search-count]').textContent();
  out.pipelineHit = await owner.locator('section li:has-text("Jamie")').count();
  // Same person twice (different email and phone): merge from the lead page.
  for (const [email, phone] of [['quinn.a@example.com', ''], ['', '(555) 444-7777']]) {
    await owner.goto(B + '/app/messages?tab=leads');
    await owner.fill('form:has(button:has-text("Add & start follow-up")) input[name=firstName]', 'Quinn');
    await owner.fill('form:has(button:has-text("Add & start follow-up")) input[name=lastName]', 'Avery');
    if (email) await owner.fill('form:has(button:has-text("Add & start follow-up")) input[name=email]', email);
    if (phone) await owner.fill('form:has(button:has-text("Add & start follow-up")) input[name=phone]', phone);
    await act(owner, 'button:has-text("Add & start follow-up")');
  }
  await owner.goto(B + '/app/messages?tab=leads&q=Quinn');
  out.quinnBefore = await owner.locator('section li:has-text("Quinn")').count();
  await owner.locator('section li:has-text("Quinn") a').first().click();
  await owner.waitForLoadState('networkidle');
  out.duplicateShown = await owner.locator('[data-duplicates] li').count();
  out.merged = await act(owner, 'button:has-text("Merge into this lead")');
  out.mergedHasBoth = [await owner.inputValue('input[name=email]'), await owner.inputValue('input[name=phone]')];
  await owner.goto(B + '/app/messages?tab=leads&q=Quinn');
  out.quinnAfter = await owner.locator('section li:has-text("Quinn")').count();
  // Team & roles: give the front desk a name; assignment shows it.
  await owner.goto(B + '/app/settings?tab=roles');
  await owner.fill('[data-staff-name="d0000000-0000-4000-8000-0000000000a3"] input[name=name]', 'Jordan "JL" Lee');
  out.staffRenamed = await act(owner, '[data-staff-name="d0000000-0000-4000-8000-0000000000a3"] button');
  await owner.goto(B + '/app/messages?tab=leads');
  await owner.locator('section li a').first().click();
  await owner.waitForLoadState('networkidle');
  out.assignOptions = await owner.locator('select[name=userId] option').allTextContents();
  console.log(JSON.stringify(out, null, 2));
  await b.close();
})().catch((e) => { console.error(e); process.exit(1); });
