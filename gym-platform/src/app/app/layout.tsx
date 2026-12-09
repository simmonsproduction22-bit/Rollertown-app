import { ThemeSwitch } from "@/components/theme-switch";
import Link from "next/link";
import { brandProps } from "@/lib/domain/brand";
import { GymLogo } from "@/components/gym-logo";
import { NavLinks } from "@/components/nav-links";
import { loadGym } from "@/lib/services/context";
import { requireSession } from "@/lib/auth/session";
import { can, ROLE_LABELS, type Capability } from "@/lib/auth/roles";
import { signOut } from "@/app/actions/staff";
import { isDemoMode } from "@/lib/env";

const NAV: { href: string; label: string; cap: Capability }[] = [
  { href: "/app/today", label: "Today", cap: "leads.manage" },
  { href: "/app", label: "Dashboard", cap: "dashboard.view" },
  { href: "/app/coach", label: "My coaching", cap: "coach.self" },
  { href: "/app/schedule", label: "Schedule", cap: "bookings.manage" },
  { href: "/app/members", label: "Members", cap: "members.view" },
  { href: "/app/coaches", label: "Coaches", cap: "reports.view" },
  { href: "/app/payments", label: "Payments", cap: "payments.view" },
  { href: "/app/payouts", label: "Coach payouts", cap: "payouts.manage" },
  { href: "/app/reports", label: "Reports", cap: "reports.view" },
  { href: "/app/messages", label: "Messages & leads", cap: "messages.view" },
  { href: "/app/ranks", label: "Belts & curriculum", cap: "ranks.promote" },
  { href: "/app/fight-team", label: "Fight team", cap: "fightteam.view" },
  { href: "/app/pos", label: "Point of sale", cap: "pos.sell" },
  { href: "/app/import", label: "Import & migration", cap: "import.run" },
  { href: "/app/settings", label: "Settings", cap: "settings.manage" },
  { href: "/app/developers", label: "API & export", cap: "export.run" },
  { href: "/kiosk", label: "Kiosk mode ↗", cap: "checkin.kiosk" },
];

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const s = await requireSession();
  const gym = await loadGym(s.store, s.gymId);
  const items = NAV.filter((n) => can(s.role, n.cap));
  return (
    <div className="min-h-screen lg:flex" {...brandProps(gym.brand_color)}>
      <aside className="border-b border-neutral-800 bg-black text-white lg:sticky lg:top-0 lg:flex lg:h-screen lg:w-60 lg:shrink-0 lg:flex-col lg:overflow-y-auto lg:border-b-0 lg:border-r">
        <div className="flex items-center justify-between gap-3 px-4 py-3 lg:flex-col lg:items-stretch lg:px-5 lg:py-5">
          <Link href="/app" className="flex min-w-0 items-center gap-3 lg:justify-center" data-gym-brand aria-label={`${gym.name} home`}>
            <GymLogo name={gym.name} logo={gym.logo_path} decorative className={gym.logo_path ? "h-10 lg:h-24" : "h-9"} />
            <span className={gym.logo_path ? "sr-only" : "truncate text-base font-bold uppercase tracking-wide"}>{gym.name}</span>
          </Link>
          <span className="flex shrink-0 items-center gap-2 lg:hidden"><ThemeSwitch className="border-neutral-700 !text-neutral-300" />{isDemoMode() && <Link href="/login" className="rounded border border-neutral-700 px-2 py-1 text-xs font-semibold text-neutral-300">Demo</Link>}</span>
        </div>
        <NavLinks items={items.map(({ href, label }) => ({ href, label }))} />
        <div className="mt-auto hidden border-t border-neutral-800 p-5 lg:block">
          <div className="text-sm font-semibold">{s.name}</div>
          <div className="text-xs text-neutral-400">{ROLE_LABELS[s.role]}</div>
          <form action={signOut}><button className="mt-2 text-xs text-neutral-400 underline hover:text-white">Switch user / sign out</button></form>
          <div className="mt-4 flex items-center gap-2"><ThemeSwitch className="border-neutral-700 !text-neutral-300" />{isDemoMode() && <Link href="/login" className="rounded border border-neutral-700 px-2 py-1.5 text-xs font-semibold text-neutral-300">Demo</Link>}</div>
          <div className="mt-3 text-[11px] text-neutral-500">Powered by [ProductName]</div>
        </div>
      </aside>
      <main id="main" className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 lg:px-8">{children}</main>
    </div>
  );
}
