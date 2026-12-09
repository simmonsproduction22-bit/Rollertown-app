import { gymInitials } from "@/lib/domain/brand";

/**
 * The gym's logo, or its initials when it has none. Logos sit on a black tile
 * so a logo drawn for a dark background still reads on the light theme.
 */
export function GymLogo({ name, logo, className = "h-10", decorative = false }: { name: string; logo: string | null; className?: string; decorative?: boolean }) {
  if (logo) {
    return (
      <span className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-black ${className}`} data-gym-logo>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={logo} alt={decorative ? "" : `${name} logo`} className="h-full w-auto object-contain" />
      </span>
    );
  }
  return <span className={`inline-grid aspect-square shrink-0 place-items-center rounded-lg bg-brand text-sm font-bold text-brand-fg ${className}`} aria-hidden data-gym-initials>{gymInitials(name)}</span>;
}
