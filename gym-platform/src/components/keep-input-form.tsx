"use client";
import { useActionState, useEffect, useRef, type ReactNode } from "react";

type State = { error?: string };

/**
 * A form whose server action returns { error } on failure (and redirects on
 * success). React clears a form after its action runs, so on an error this
 * puts back what was typed and shows the error above the fields.
 */
export function KeepInputForm({ action, children, className, id }: { action: (prev: State, f: FormData) => Promise<State>; children: ReactNode; className?: string; id?: string }) {
  const ref = useRef<HTMLFormElement>(null);
  const sent = useRef<FormData | null>(null);
  const [state, formAction] = useActionState(async (prev: State, f: FormData) => { sent.current = f; return action(prev, f); }, {});
  useEffect(() => {
    const form = ref.current, f = sent.current;
    if (!state.error || !form || !f) return;
    // After React's own reset of the form.
    const t = setTimeout(() => {
      for (const el of Array.from(form.elements) as (HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement)[]) {
        if (!el.name || (el as HTMLInputElement).type === "hidden" || (el as HTMLInputElement).type === "submit") continue;
        if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) el.checked = f.getAll(el.name).includes(el.value);
        else el.value = String(f.get(el.name) ?? "");
      }
    }, 0);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <form data-noguard ref={ref} action={formAction} className={className} id={id}>
      {state.error && <p role="alert" data-form-error className="rounded-lg border border-bad/40 bg-bad/10 px-3 py-2 text-sm font-medium text-bad">{state.error}</p>}
      {children}
    </form>
  );
}
