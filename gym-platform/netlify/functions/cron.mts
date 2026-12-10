// Runs the gym's scheduled work every 15 minutes: class reminders, keeping the
// schedule filled in for the weeks ahead, retrying failed payments, and so on.
// It only knocks on the app's own /api/cron door with the shared secret; the
// work itself lives in the app. Netlify runs this on published deploys only.
declare const Netlify: { env: { get(name: string): string | undefined } };

async function runScheduledWork() {
  const secret = Netlify.env.get("CRON_SECRET");
  const site = Netlify.env.get("NEXT_PUBLIC_APP_URL") || Netlify.env.get("URL");
  // Demo sites and half-configured sites have nothing to run.
  if (!secret || !site || Netlify.env.get("DEMO_MODE") === "true") {
    console.log("cron: skipped (no CRON_SECRET or site address, or demo mode)");
    return;
  }
  const res = await fetch(`${site.replace(/\/$/, "")}/api/cron`, { headers: { authorization: `Bearer ${secret}` } });
  console.log(`cron: ${res.status} ${(await res.text()).slice(0, 500)}`);
}

export default runScheduledWork;

export const config = {
  schedule: "*/15 * * * *", // every 15 minutes (UTC; the app works out each gym's local time itself)
};
