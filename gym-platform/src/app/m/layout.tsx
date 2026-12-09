import { ThemeSwitch } from "@/components/theme-switch";
import type { Metadata } from "next";
import { RegisterServiceWorker } from "@/components/register-sw";
import { GymLogo } from "@/components/gym-logo";
import { brandProps } from "@/lib/domain/brand";
import { loadGym } from "@/lib/services/context";
import Link from "next/link";
import { requireSession } from "@/lib/auth/session";
import { signOut } from "@/app/actions/staff";

const TABS = [["/m", "Home"], ["/m/book", "Classes"], ["/m/privates", "Privates"], ["/m/pay", "Pay"]] as const;

export const metadata: Metadata = {
  manifest: "/m/manifest.webmanifest",
  icons: { icon: "/m/icon?size=192", apple: "/m/icon?size=180" },
  appleWebApp: { capable: true, statusBarStyle: "black-translucent" },
};

/** Member PWA shell: phone-first, bottom tab bar with large tap targets. */
export default async function MemberLayout({ children }: { children: React.ReactNode }) {
  const s = await requireSession("member.self");
  const gym = await loadGym(s.store, s.gymId);
  return (
    <div className="mx-auto min-h-screen max-w-lg pb-24" {...brandProps(gym.brand_color)}>
      <header className="flex items-center justify-between px-4 py-4"><span className="flex items-center gap-2 font-bold uppercase tracking-wide" data-gym-brand><GymLogo name={gym.name} logo={gym.logo_path} decorative className="h-12" /><span className={gym.logo_path ? "sr-only" : ""}>{gym.name}</span></span><span className="flex items-center gap-3"><ThemeSwitch /><form action={signOut}><button className="text-xs text-muted underline">{s.name} · sign out</button></form></span></header>
      <main id="main" className="px-4">{children}</main>
      <RegisterServiceWorker />
      <nav aria-label="Member" className="fixed inset-x-0 bottom-0 border-t border-line bg-surface/95 backdrop-blur">
        <ul className="mx-auto grid max-w-lg grid-cols-4">{TABS.map(([href, label]) => <li key={href}><Link href={href} className="flex min-h-16 items-center justify-center text-sm font-semibold text-muted hover:text-fg aria-[current=page]:text-fg">{label}</Link></li>)}</ul>
      </nav>
    </div>
  );
}
