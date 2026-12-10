"use client";
import { useEffect } from "react";

/**
 * Stops a double tap from doing something twice (charging a card twice,
 * recording a payment twice). While a form's first submit is still being
 * handled, further submits of that same form are ignored and its buttons look
 * dimmed. The form is released when the page moves on, or after 8 seconds.
 */
export function SubmitGuard() {
  useEffect(() => {
    const busy = new Map<HTMLFormElement, number>();
    const release = (form: HTMLFormElement) => { window.clearTimeout(busy.get(form)); busy.delete(form); delete form.dataset.busy; };
    const releaseAll = () => [...busy.keys()].forEach(release);
    const onSubmit = (e: SubmitEvent) => {
      const form = e.target as HTMLFormElement | null;
      // Search forms, and forms that show their own errors without leaving the page, look after themselves.
      if (!(form instanceof HTMLFormElement) || form.getAttribute("role") === "search" || form.getAttribute("method")?.toLowerCase() === "get" || "noguard" in form.dataset) return;
      if (busy.has(form)) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      form.dataset.busy = "1";
      busy.set(form, window.setTimeout(() => release(form), 8000));
    };
    const { pushState, replaceState } = history;
    history.pushState = function (...a) { releaseAll(); return pushState.apply(this, a); };
    history.replaceState = function (...a) { releaseAll(); return replaceState.apply(this, a); };
    window.addEventListener("submit", onSubmit, true);
    window.addEventListener("popstate", releaseAll);
    return () => {
      window.removeEventListener("submit", onSubmit, true);
      window.removeEventListener("popstate", releaseAll);
      history.pushState = pushState; history.replaceState = replaceState;
      releaseAll();
    };
  }, []);
  return null;
}
