"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

/** Staff sidebar links. The current section is marked with the gym's accent. */
export function NavLinks({ items }: { items: { href: string; label: string }[] }) {
  const path = usePathname() ?? "";
  // The longest matching link wins, so "/app" isn't lit on every page.
  const current = items.filter((n) => path === n.href || path.startsWith(n.href + "/")).sort((a, b) => b.href.length - a.href.length)[0]?.href;
  return (
    <nav aria-label="Main" className="flex gap-1 overflow-x-auto px-2 pb-3 lg:flex-col lg:gap-0.5 lg:overflow-visible lg:px-3">
      {items.map((n) => {
        const on = n.href === current;
        return (
          <Link key={n.href} href={n.href} aria-current={on ? "page" : undefined}
            className={`whitespace-nowrap rounded-md border-l-2 px-3 py-2 text-sm font-medium ${on ? "border-brand bg-white/10 text-white" : "border-transparent text-neutral-400 hover:bg-white/5 hover:text-white"}`}>
            {n.label}
          </Link>
        );
      })}
    </nav>
  );
}
