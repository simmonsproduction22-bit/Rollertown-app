import "server-only";
import { redirect } from "next/navigation";
import { requireSession, authorize, type Session } from "@/lib/auth/session";
import type { Capability } from "@/lib/auth/roles";
import { serviceStore } from "@/lib/data";
import type { Store } from "@/lib/data/store";
import { payments } from "@/lib/payments/stripe";
import { loadGym, type Ctx } from "@/lib/services/context";
import { DEMO_GYM_ID } from "@/lib/seed/constants";
import { fail } from "@/lib/result";
import { isDemoMode } from "@/lib/env";
import { safeNext } from "@/lib/auth/safe-next";

export async function ctxFor(s: Session): Promise<Ctx> {
  return { store: s.store, gym: await loadGym(s.store, s.gymId), actor: { userId: s.userId, label: s.name, role: s.role }, payments: payments(), now: () => new Date() };
}

/** For pages. */
export async function pageCtx(cap?: Capability): Promise<{ s: Session; ctx: Ctx }> {
  const s = await requireSession(cap);
  return { s, ctx: await ctxFor(s) };
}

/** For public pages / webhooks / API keys: service store, explicit gym. */
export async function publicCtx(gymSlugOrId: string, store?: Store): Promise<Ctx> {
  const st = store ?? (await serviceStore());
  const bySlug = await st.first("gyms", { where: { slug: gymSlugOrId } });
  const gym = bySlug ?? (await st.get("gyms", gymSlugOrId)) ?? (isDemoMode() ? await st.get("gyms", DEMO_GYM_ID) : null);
  if (!gym) redirect("/");
  return { store: st, gym: await loadGym(st, gym.id), actor: { userId: null, label: "public", role: "public" }, payments: payments(), now: () => new Date() };
}

/**
 * Wraps a server action: authorize → run → redirect back with a flash.
 * redirect() must be called outside try/catch (it throws by design).
 */
export async function runAction(cap: Capability, back: string, fn: (ctx: Ctx, s: Session) => Promise<string | void>): Promise<never> {
  let target: string;
  try {
    const s = await authorize(cap);
    const msg = await fn(await ctxFor(s), s);
    target = withParam(back, "msg", msg ?? "Saved.");
  } catch (e) {
    target = withParam(back, "err", fail(e).error ?? "Something went wrong");
  }
  redirect(target);
}

export type FormState = { error?: string };
/**
 * Like runAction, for forms using KeepInputForm (useActionState): an error
 * comes back to the form, which keeps what was typed; success redirects.
 */
export async function runFormAction(cap: Capability, back: string, fn: (ctx: Ctx, s: Session) => Promise<string | void>): Promise<FormState> {
  let target: string;
  try {
    const s = await authorize(cap);
    target = withParam(back, "msg", (await fn(await ctxFor(s), s)) ?? "Saved.");
  } catch (e) {
    return { error: fail(e).error ?? "Something went wrong" };
  }
  redirect(target);
}

/**
 * Member self-service actions (book, cancel, buy, sign). Members only have
 * read access in RLS, so the action must check ownership in `fn` (see
 * `assertMine` in app/actions/member.ts) and the writes then run on the
 * service store. Never pass ids from the form to a service without that check.
 */
export async function runMemberAction(back: string, fn: (ctx: Ctx, s: Session) => Promise<string | void>): Promise<never> {
  let target: string;
  try {
    const s = await authorize("member.self");
    const store = await serviceStore();
    const ctx: Ctx = { store, gym: await loadGym(store, s.gymId), actor: { userId: s.userId, label: s.name, role: s.role }, payments: payments(), now: () => new Date() };
    const msg = await fn(ctx, s);
    target = withParam(back, "msg", msg ?? "Saved.");
  } catch (e) {
    target = withParam(back, "err", fail(e).error ?? "Something went wrong");
  }
  redirect(target);
}

/**
 * For phone webhooks: the gym named by ?gym=<slug>, or null when it's missing
 * or unknown (outside demo mode), so the route can refuse instead of
 * redirecting or landing on another gym. When the number that was called or
 * texted (`To`) is registered to a gym, that gym wins, and a ?gym= naming a
 * different gym is refused as a crossed-wires setup.
 */
export async function webhookGymCtx(slug: string | null, to?: string | null): Promise<Ctx | null> {
  const st = await serviceStore();
  const owner = to ? await st.first("gym_phone_numbers", { where: { phone: to } }) : null;
  if (owner) {
    const named = slug ? await st.first("gyms", { where: { slug } }) : null;
    if (slug && named?.id !== owner.gym_id) return null;
    return publicCtx(owner.gym_id, st);
  }
  if (!slug) return isDemoMode() ? publicCtx(DEMO_GYM_ID, st) : null;
  const gym = await st.first("gyms", { where: { slug } });
  if (!gym) return isDemoMode() ? publicCtx(DEMO_GYM_ID, st) : null;
  return publicCtx(gym.id, st);
}

/**
 * Same ctx on the service store, for a write the user's RLS role can't make
 * but the app has already checked (e.g. a coach's "Lesson done" writes the
 * payout ledger, which only managers may write directly). Call it only after
 * an explicit ownership check against the user-scoped ctx.
 */
export async function elevate(ctx: Ctx): Promise<Ctx> {
  return { ...ctx, store: await serviceStore() };
}

/** Adds ?key=value to a same-site path. `url` often comes from a form field, so anything off-site falls back to "/". */
export function withParam(rawUrl: string, key: string, value: string): string {
  const url = safeNext(rawUrl, "/");
  const hashAt = url.indexOf("#");
  const hash = hashAt >= 0 ? url.slice(hashAt) : "";
  const [path, q = ""] = (hashAt >= 0 ? url.slice(0, hashAt) : url).split("?");
  const p = new URLSearchParams(q);
  p.delete("msg");
  p.delete("err");
  p.set(key, value);
  return `${path}?${p.toString()}${hash}`;
}

export type SP = Promise<Record<string, string | string[] | undefined>>;
export const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
