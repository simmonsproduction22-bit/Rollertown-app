"use client";
import Link from "next/link";

/** Shown when a page hits an unexpected problem, instead of a blank "Application error". */
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main id="main" className="mx-auto max-w-md px-4 py-16 text-center">
      <h1 className="text-2xl font-bold">Something went wrong</h1>
      <p className="mt-2 text-muted">Nothing was lost. Try again, and if it keeps happening tell the gym owner.</p>
      {error.digest && <p className="mt-2 text-xs text-muted">Reference: {error.digest}</p>}
      <div className="mt-6 flex justify-center gap-3">
        <button onClick={reset} className="min-h-11 rounded-lg bg-brand px-5 font-semibold text-brand-fg">Try again</button>
        <Link href="/" className="min-h-11 rounded-lg border border-line px-5 py-2.5">Go home</Link>
      </div>
    </main>
  );
}
