// Sample data for the Iron MMA home-screen concepts. Fictional people, 555
// numbers, nothing read from or written to Supabase. Rows follow the shapes of
// the real tables (members, leads, call_events, billing_issues,
// billing_recoveries, class_sessions) so a chosen design maps straight onto
// the app's Store.
//
//   node design/home-concepts/generate.mjs
//
// writes sample-data.json and home-concepts.html (from home-concepts.src.html).
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// Friday Nov 20 2026, 4:40 PM in Richardson, TX (UTC-6).
const NOW = new Date("2026-11-20T22:40:00Z");
const TZ_OFFSET_H = -6;

function rng(seed) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, int: (lo, hi) => Math.floor(next() * (hi - lo + 1)) + lo, pick: (xs) => xs[Math.floor(next() * xs.length)], chance: (p) => next() < p };
}
const r = rng(20261120);
let n = 0;
const id = (p) => `${p}_${String(++n).padStart(4, "0")}`;
const ago = (h) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const local = (dayOffset, hh, mm = 0) => new Date(Date.UTC(2026, 10, 20 + dayOffset, hh - TZ_OFFSET_H, mm)).toISOString();
const phone = () => `+1555${String(r.int(1000000, 1999999)).slice(0, 7)}`;

const FIRST = ["Marcus", "Ana", "Deshawn", "Priya", "Luis", "Kayla", "Tomás", "Brianna", "Kenji", "Aaliyah", "Cody", "Mariana", "Jalen", "Hannah", "Omar", "Sofia", "Trey", "Mei", "Andre", "Lena", "Diego", "Taylor", "Isaiah", "Grace", "Nate", "Camila", "Ethan", "Zoe", "Rashad", "Ivy", "Mateo", "Jasmine", "Wyatt", "Nia", "Caleb", "Elena", "Malik", "Chloe", "Victor", "Riley"];
const LAST = ["Brooks", "Nguyen", "Ramirez", "Patel", "Okafor", "Henderson", "Castillo", "Kim", "Walker", "Reyes", "Foster", "Alvarez", "Price", "Tran", "Coleman", "Ortiz", "Hayes", "Shah", "Morales", "Bennett", "Diaz", "Grant", "Le", "Washington", "Vega", "Hughes", "Flores", "Barnes", "Chen", "Ross"];
const PROGRAMS = [
  { name: "Brazilian Jiu-Jitsu", plan: "Unlimited BJJ", cents: 17900 },
  { name: "Muay Thai", plan: "Unlimited Striking", cents: 16900 },
  { name: "MMA", plan: "Unlimited All Access", cents: 19900 },
  { name: "Kids Martial Arts", plan: "Kids 2x / Week", cents: 12900 },
  { name: "Boxing", plan: "Boxing 3x / Week", cents: 14900 },
];
const COACHES = ["Coach Ray", "Coach Danielle", "Coach Victor", "Coach Sam"];

// ---------------------------------------------------------------- members
const members = [];
const statusPlan = [["active", 121], ["trial", 7], ["past_due", 6], ["frozen", 5], ["alumni", 11]];
for (const [status, count] of statusPlan) {
  for (let i = 0; i < count; i++) {
    const p = r.pick(PROGRAMS);
    const joinedDaysAgo = status === "trial" ? r.int(0, 12) : status === "active" && i < 9 ? r.int(1, 19) : r.int(25, 900);
    const lapsed = status === "active" && i % 11 === 5;
    members.push({
      id: id("mem"), first_name: r.pick(FIRST), last_name: r.pick(LAST), status, program: p.name, membership_name: p.plan,
      phone: phone(), joined_on: ago(joinedDaysAgo * 24).slice(0, 10),
      last_check_in_at: status === "alumni" ? ago(r.int(40, 200) * 24) : lapsed ? ago(r.int(15, 40) * 24) : ago(r.int(1, 160)),
    });
  }
}
const newThisMonth = members.filter((m) => m.status === "active" && m.joined_on >= "2026-11-01").length;

// ---------------------------------------------------------------- leads
const SOURCE_LABEL = { missed_call: "a missed call", web_form: "the website", instagram: "Instagram", google: "Google", walk_in: "a walk-in", referral: "a referral", facebook: "Facebook" };
const SOURCES = ["missed_call", "web_form", "instagram", "google", "walk_in", "referral", "facebook"];
const INTEREST = ["BJJ for self-defense", "Kids class for my 8 year old", "Muay Thai to get in shape", "MMA, some wrestling background", "Boxing, beginner", "Women's BJJ", "Private lessons"];
const leads = [];
const stagePlan = [["new", 6], ["contacted", 7], ["trial_booked", 4], ["trial_done", 2], ["joined", 5], ["lost", 3]];
for (const [stage, count] of stagePlan) {
  for (let i = 0; i < count; i++) {
    const createdH = stage === "new" ? r.int(1, 30) : r.int(20, 24 * 20);
    const contacted = stage !== "new";
    leads.push({
      id: id("lead"), first_name: r.pick(FIRST), last_name: r.pick(LAST), phone: phone(), source: r.pick(SOURCES), interest: r.pick(INTEREST), stage,
      created_at: ago(createdH), last_contact_at: contacted ? ago(Math.max(1, createdH - r.int(1, 12))) : null,
      next_followup_on: stage === "contacted" ? ago(-r.int(-30, 40)).slice(0, 10) : null,
      trial_at: stage === "trial_booked" ? local(r.int(0, 3), r.pick([12, 18, 19])) : null,
      assigned_label: r.chance(0.6) ? r.pick(["Jordan (front desk)", "Coach Ray", "Danielle"]) : null,
      replied_unread: stage === "contacted" && r.chance(0.35),
    });
    const l = leads[leads.length - 1];
    if (l.replied_unread) l.last_contact_at = ago(r.int(1, 5));
  }
}
// Two of the new leads came in from a missed call this afternoon.
leads.filter((l) => l.stage === "new").slice(0, 2).forEach((l, i) => { l.source = "missed_call"; l.created_at = ago(1 + i * 2); });

// ---------------------------------------------------------------- missed calls (call_events)
const call_events = [];
for (let i = 0; i < 31; i++) {
  const h = r.int(0, 24 * 7);
  const missed = r.chance(0.42) || h < 5;
  const known = r.chance(0.35) ? r.pick(members) : null;
  const lead = !known && missed && r.chance(0.5) ? r.pick(leads) : null;
  call_events.push({
    id: id("call"), from_phone: known?.phone ?? lead?.phone ?? phone(), caller_label: known ? `${known.first_name} ${known.last_name}` : lead ? `${lead.first_name} ${lead.last_name}` : null,
    is_member: !!known, outcome: missed ? "missed" : "answered", voicemail_seconds: missed && r.chance(0.4) ? r.int(8, 52) : null,
    text_back_status: missed ? (r.chance(0.85) ? "sent" : "not_sent") : null,
    followup_status: !missed ? "done" : h < 30 ? (r.chance(0.6) ? "open" : "done") : (r.chance(0.1) ? "open" : "done"),
    created_at: ago(h + r.next()),
  });
}
// This afternoon's calls nobody has returned yet.
const newLeads = leads.filter((l) => l.stage === "new");
const pastDueMember = members.find((m) => m.status === "past_due");
for (const [minAgo, who, vm] of [[12, null, 27], [38, newLeads[0], null], [95, pastDueMember, 41], [160, newLeads[1], null], [240, null, null]]) {
  const isMember = who === pastDueMember;
  call_events.push({ id: id("call"), from_phone: who?.phone ?? phone(), caller_label: who ? `${who.first_name} ${who.last_name}` : null, is_member: isMember, outcome: "missed", voicemail_seconds: vm, text_back_status: isMember ? "not_sent" : "sent", followup_status: "open", created_at: ago(minAgo / 60) });
}
for (const c of call_events) if (c.followup_status === "open" && c.created_at < ago(5)) c.followup_status = "done";
call_events.sort((a, b) => b.created_at.localeCompare(a.created_at));

// ---------------------------------------------------------------- billing issues + recoveries
const billing_issues = [];
const billing_recoveries = [];
const VIA = ["card_at_desk", "cash", "card_on_file", "card_retry", "check", "paid_at_source"];
const owing = members.filter((m) => m.status === "past_due");
for (const m of owing) {
  const p = PROGRAMS.find((x) => x.name === m.program);
  billing_issues.push({ id: id("iss"), member_id: m.id, member_label: `${m.first_name} ${m.last_name}`, kind: r.chance(0.7) ? "failed_payment" : "overdue_balance", amount_cents: p.cents, membership_name: p.plan, occurred_on: ago(r.int(2, 26) * 24).slice(0, 10), status: "open", followup_status: r.pick(["not_contacted", "contacted", "promised_to_pay"]), promised_on: null });
}
billing_issues.filter((i) => i.followup_status === "promised_to_pay").forEach((i, k) => { i.promised_on = ago(-24 * k).slice(0, 10); });
// Resolved in the last 60 days, with how the money came back.
for (let i = 0; i < 26; i++) {
  const m = r.pick(members.filter((x) => x.status === "active"));
  const p = PROGRAMS.find((x) => x.name === m.program);
  const paidH = r.int(2, 24 * 58);
  const via = r.pick(VIA);
  const issue = { id: id("iss"), member_id: m.id, member_label: `${m.first_name} ${m.last_name}`, kind: "failed_payment", amount_cents: p.cents, membership_name: p.plan, occurred_on: ago(paidH + r.int(24, 24 * 9)).slice(0, 10), status: "resolved", resolved_reason: "paid", resolved_at: ago(paidH), followup_status: "resolved" };
  billing_issues.push(issue);
  billing_recoveries.push({ id: id("rec"), issue_id: issue.id, member_label: issue.member_label, amount_cents: p.cents, via, recorded_by_label: via === "card_retry" ? null : r.pick(["Jordan", "Danielle", "Connor"]), created_at: ago(paidH) });
}
billing_recoveries.sort((a, b) => b.created_at.localeCompare(a.created_at));

// ---------------------------------------------------------------- today's classes (class_sessions)
const class_sessions = [
  ["6:00 AM", 6, "Fundamentals BJJ", "Coach Ray", 20, 14, true],
  ["12:00 PM", 12, "Open Mat", "Coach Danielle", 30, 11, true],
  ["4:30 PM", 16.5, "Kids Martial Arts", "Coach Sam", 24, 22, true],
  ["5:30 PM", 17.5, "Muay Thai", "Coach Victor", 24, 19, false],
  ["6:30 PM", 18.5, "MMA Sparring", "Coach Ray", 18, 18, false],
  ["7:30 PM", 19.5, "No-Gi BJJ", "Coach Danielle", 26, 17, false],
].map(([label, hour, name, coach, capacity, booked, done]) => ({ id: id("ses"), starts_label: label, starts_at: local(0, Math.floor(hour), (hour % 1) * 60), name, coach, capacity, booked, checked_in: done ? Math.max(0, booked - r.int(0, 3)) : 0, trial_count: name === "Muay Thai" ? 2 : name === "No-Gi BJJ" ? 1 : 0, waitlist: booked >= capacity ? 3 : 0 }));

// ---------------------------------------------------------------- the home screen's numbers
const sum = (xs) => xs.reduce((a, x) => a + x, 0);
const since = (days) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const rec30 = billing_recoveries.filter((x) => x.created_at >= since(30));
const rec60to30 = billing_recoveries.filter((x) => x.created_at < since(30) && x.created_at >= since(60));
const openIssues = billing_issues.filter((i) => i.status === "open");
const missedOpen = call_events.filter((c) => c.outcome === "missed" && c.followup_status === "open");
const missedWeek = call_events.filter((c) => c.outcome === "missed");
const openLeads = leads.filter((l) => !["joined", "lost"].includes(l.stage));
const weekBuckets = [3, 2, 1, 0].map((w) => sum(billing_recoveries.filter((x) => x.created_at < since(w * 7) && x.created_at >= since(w * 7 + 7)).map((x) => x.amount_cents)));
const callDays = [6, 5, 4, 3, 2, 1, 0].map((d) => {
  const day = new Date(NOW.getTime() + TZ_OFFSET_H * 3_600_000 - d * 86_400_000).toISOString().slice(0, 10);
  const of = call_events.filter((c) => new Date(new Date(c.created_at).getTime() + TZ_OFFSET_H * 3_600_000).toISOString().slice(0, 10) === day);
  return { day, label: new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short" }), total: of.length, missed: of.filter((c) => c.outcome === "missed").length };
});

const summary = {
  gym: { name: "Iron MMA", city: "Richardson, TX", owner_first_name: "Connor" },
  now: NOW.toISOString(), now_label: "Friday, Nov 20 · 4:40 PM",
  members: {
    active: members.filter((m) => m.status === "active").length, trial: members.filter((m) => m.status === "trial").length,
    past_due: members.filter((m) => m.status === "past_due").length, frozen: members.filter((m) => m.status === "frozen").length,
    new_this_month: newThisMonth, checked_in_today: sum(class_sessions.map((s) => s.checked_in)),
    not_seen_14d: members.filter((m) => m.status === "active" && m.last_check_in_at < since(14)).length,
  },
  leads: {
    open: openLeads.length, new_uncontacted: leads.filter((l) => l.stage === "new").length, replied: leads.filter((l) => l.replied_unread).length,
    trials_booked: leads.filter((l) => l.stage === "trial_booked").length, joined_30d: leads.filter((l) => l.stage === "joined").length,
    by_stage: ["new", "contacted", "trial_booked", "trial_done"].map((s) => ({ stage: s, count: leads.filter((l) => l.stage === s).length })),
    todo: [...leads.filter((l) => l.replied_unread), ...leads.filter((l) => l.stage === "new")].slice(0, 5).map((l) => ({ name: `${l.first_name} ${l.last_name}`, why: l.replied_unread ? "Replied to your text" : `New from ${SOURCE_LABEL[l.source]}`, interest: l.interest, age_h: Math.round((NOW - new Date(l.last_contact_at ?? l.created_at)) / 3_600_000) })),
  },
  calls: {
    missed_open: missedOpen.length, missed_7d: missedWeek.length, total_7d: call_events.length,
    texted_back_7d: missedWeek.filter((c) => c.text_back_status === "sent").length, by_day: callDays,
    queue: missedOpen.slice(0, 5).map((c) => ({ who: c.caller_label ?? `(555) ${c.from_phone.slice(5, 8)}-${c.from_phone.slice(8)}`, known: !!c.caller_label, is_member: c.is_member, voicemail_seconds: c.voicemail_seconds, texted: c.text_back_status === "sent", age_min: Math.round((NOW - new Date(c.created_at)) / 60_000) })),
  },
  payments: {
    recovered_30d_cents: sum(rec30.map((x) => x.amount_cents)), recovered_30d_count: rec30.length, recovered_prev_30d_cents: sum(rec60to30.map((x) => x.amount_cents)),
    owed_cents: sum(openIssues.map((i) => i.amount_cents)), owed_count: openIssues.length,
    promises_due: openIssues.filter((i) => i.promised_on && i.promised_on <= NOW.toISOString().slice(0, 10)).length,
    by_week_cents: weekBuckets,
    by_via: Object.entries(rec30.reduce((a, x) => ({ ...a, [x.via]: (a[x.via] ?? 0) + x.amount_cents }), {})).map(([via, cents]) => ({ via, cents })).sort((a, b) => b.cents - a.cents),
    owed: openIssues.slice(0, 4).map((i) => ({ name: i.member_label, cents: i.amount_cents, plan: i.membership_name, kind: i.kind, followup: i.followup_status, since: i.occurred_on })),
    latest: rec30.slice(0, 3).map((x) => ({ name: x.member_label, cents: x.amount_cents, via: x.via, at: x.created_at })),
  },
  classes: class_sessions,
};

const dataset = { generated_for: "Iron MMA home-screen concepts (sample data only)", now: NOW.toISOString(), members, leads, call_events, billing_issues, billing_recoveries, class_sessions };
writeFileSync(join(here, "sample-data.json"), JSON.stringify(dataset, null, 1) + "\n");
const src = readFileSync(join(here, "home-concepts.src.html"), "utf8");
writeFileSync(join(here, "home-concepts.html"), src.replace("/*__SUMMARY__*/null", JSON.stringify(summary)));
console.log(JSON.stringify(summary, null, 1).slice(0, 2500));
