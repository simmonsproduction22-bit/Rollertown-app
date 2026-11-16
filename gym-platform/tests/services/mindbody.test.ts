import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createMindbodyClient, MindbodyError } from "@/lib/integrations/mindbody/client";
import { mapClient, mapTransaction, mindbodySource, owedCents } from "@/lib/integrations/mindbody/adapter";
import { liveSyncAllowed, MINDBODY_CAPABILITIES } from "@/lib/integrations/mindbody/capabilities";

/**
 * Everything here runs against a mocked fetch. No request reaches Mindbody.
 * The response shapes are our assumptions (see capabilities.ts), not verified ones.
 */
const CFG = { apiKey: "test-api-key-123", siteId: "-99", username: "staffuser", password: "s3cret-pass", baseUrl: "https://mb.test/public/v6" };
type Call = { url: string; init: RequestInit };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function mockFetch(handler: (url: URL, init: RequestInit, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = vi.fn(async (u: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(u), init: init ?? {} });
    return handler(new URL(String(u)), init ?? {}, calls.length);
  });
  return { f: f as unknown as typeof fetch, calls };
}
const tokenOk = (url: URL) => (url.pathname.endsWith("/usertoken/issue") ? json({ AccessToken: "tok-abc-999" }) : null);
const noSleep = async () => {};

describe("Mindbody client (mocked)", () => {
  it("sends Api-Key and SiteId, gets a staff token, and uses it as a bearer token", async () => {
    const { f, calls } = mockFetch((u) => tokenOk(u) ?? json({ Clients: [], PaginationResponse: { TotalResults: 0 } }));
    const c = createMindbodyClient(CFG, { fetch: f, sleep: noSleep });
    await c.get("/client/clients");
    const tokenCall = calls[0];
    expect(tokenCall.url).toContain("/usertoken/issue");
    expect(JSON.parse(String(tokenCall.init.body))).toEqual({ Username: "staffuser", Password: "s3cret-pass" });
    const h = calls[1].init.headers as Record<string, string>;
    expect(h["Api-Key"]).toBe(CFG.apiKey);
    expect(h.SiteId).toBe("-99");
    expect(h.Authorization).toBe("Bearer tok-abc-999");
    expect(calls[1].init.method).toBe("GET");
  });

  it("refreshes the token once on 401", async () => {
    let tokens = 0;
    const { f } = mockFetch((u, _i, n) => {
      if (u.pathname.endsWith("/usertoken/issue")) { tokens++; return json({ AccessToken: `tok-${tokens}-xyz` }); }
      return n === 2 ? json({ Error: "expired" }, 401) : json({ ok: true });
    });
    const c = createMindbodyClient(CFG, { fetch: f, sleep: noSleep });
    expect(await c.get("/client/clients")).toEqual({ ok: true });
    expect(tokens).toBe(2);
  });

  it("bad credentials fail with an auth error that contains no secrets", async () => {
    const { f } = mockFetch((u) => (u.pathname.endsWith("/usertoken/issue") ? json({ Error: `bad login for staffuser / s3cret-pass with key test-api-key-123` }, 401) : json({})));
    const c = createMindbodyClient(CFG, { fetch: f, sleep: noSleep });
    const err = (await c.get("/client/clients").catch((e: unknown) => e)) as MindbodyError;
    expect(err).toBeInstanceOf(MindbodyError);
    expect(err.code).toBe("auth");
    expect(err.message).not.toContain("s3cret-pass");
    expect(err.message).not.toContain("test-api-key-123");
    expect(err.message).not.toContain("staffuser");
  });

  it("backs off and retries on 429 (honouring Retry-After), then succeeds", async () => {
    const waits: number[] = [];
    const { f } = mockFetch((u, _i, n) => tokenOk(u) ?? (n <= 3 ? json({}, 429, { "retry-after": "2" }) : json({ ok: 1 })));
    const c = createMindbodyClient(CFG, { fetch: f, sleep: async (ms) => { waits.push(ms); } });
    expect(await c.get("/x")).toEqual({ ok: 1 });
    expect(waits).toEqual([2000, 2000]);
  });

  it("gives up after the retry limit on an outage", async () => {
    const { f } = mockFetch((u) => tokenOk(u) ?? json({}, 503));
    const c = createMindbodyClient(CFG, { fetch: f, sleep: noSleep, maxAttempts: 3 });
    await expect(c.get("/x")).rejects.toMatchObject({ code: "server", status: 503 });
  });

  it("network failures are retried, then reported", async () => {
    const { f } = mockFetch((u) => { const t = tokenOk(u); if (t) return t; throw new Error("ECONNRESET"); });
    const c = createMindbodyClient(CFG, { fetch: f, sleep: noSleep, maxAttempts: 2 });
    await expect(c.get("/x")).rejects.toMatchObject({ code: "network" });
  });

  it("pages with Limit/Offset until TotalResults", async () => {
    const all = Array.from({ length: 5 }, (_, i) => ({ Id: String(i) }));
    const { f, calls } = mockFetch((u) => {
      const t = tokenOk(u); if (t) return t;
      const off = Number(u.searchParams.get("Offset")); const lim = Number(u.searchParams.get("Limit"));
      return json({ Clients: all.slice(off, off + lim), PaginationResponse: { TotalResults: all.length } });
    });
    const c = createMindbodyClient(CFG, { fetch: f, sleep: noSleep, pageSize: 2 });
    expect((await c.paged("/client/clients", "Clients")).map((x) => (x as { Id: string }).Id)).toEqual(["0", "1", "2", "3", "4"]);
    expect(calls.filter((x) => x.url.includes("/client/clients"))).toHaveLength(3);
  });

  it("stops at the page cap instead of looping forever", async () => {
    const { f } = mockFetch((u) => tokenOk(u) ?? json({ Clients: [{ Id: "1" }, { Id: "2" }] }));
    const c = createMindbodyClient(CFG, { fetch: f, sleep: noSleep, pageSize: 2, maxPages: 3 });
    await expect(c.paged("/client/clients", "Clients")).rejects.toMatchObject({ code: "too_many_pages" });
  });
});

describe("Mindbody mapping (assumed field names)", () => {
  it("maps contact, consent and the stable id, and normalises US phones", () => {
    expect(mapClient({ UniqueId: 1001, Id: "A7", FirstName: "Ana", LastName: "Lopez", Email: "ana@example.com", MobilePhone: "(555) 123-4567", Active: true, SendAccountEmails: true, SendAccountTexts: false }))
      .toEqual({ externalId: "1001", firstName: "Ana", lastName: "Lopez", email: "ana@example.com", phone: "+15551234567", active: true, emailOptOut: false, smsOptOut: true });
    expect(mapClient({ FirstName: "No id" })).toBeNull();
  });
  it("reads only id, client, amount, date and status from a transaction; never card data", () => {
    const t = mapTransaction({ TransactionId: 9, ClientId: "A7", Amount: 150, Status: "Declined", TransactionTime: "2026-11-01T10:00:00", CardType: "Visa", LastFour: "4242", CreditCardNumber: "4242424242424242" });
    expect(t).toEqual({ id: "9", clientId: "A7", amountCents: 15000, on: "2026-11-01", status: "Declined", failed: true });
    expect(JSON.stringify(t)).not.toContain("4242");
    expect(mapTransaction({ TransactionId: 10, ClientId: "A7", Amount: 150, Status: "Approved" })!.failed).toBe(false);
  });
  it("owed amount from balance (sign is an unverified assumption)", () => {
    expect(owedCents({ AccountBalance: -45.5 })).toBe(4550);
    expect(owedCents({ AccountBalance: 20 })).toBe(0);
    expect(owedCents({})).toBeNull();
  });
});

describe("Mindbody source (mocked)", () => {
  const clients = [
    { UniqueId: 1, Id: "A1", FirstName: "Ana", LastName: "Lopez", Email: "ana@example.com", Active: true },
    { UniqueId: 2, Id: "B2", FirstName: "Ben", LastName: "Ortiz", Email: "ben@example.com", Active: true },
    { UniqueId: 3, Id: "C3", FirstName: "Cy", LastName: "Park", Email: "cy@example.com", Active: false },
  ];
  const txns = [
    { TransactionId: 50, ClientId: "A1", Amount: 150, Status: "Declined", TransactionTime: "2026-11-01T10:00:00" },
    { TransactionId: 51, ClientId: "B2", Amount: 99, Status: "Declined", TransactionTime: "2026-10-01T10:00:00" },
    { TransactionId: 52, ClientId: "B2", Amount: 99, Status: "Approved", TransactionTime: "2026-10-05T10:00:00" },
  ];
  const balances = [{ UniqueId: 3, AccountBalance: -40 }, { UniqueId: 1, AccountBalance: -150 }];
  const handler = (overrides: Record<string, () => Response> = {}) => (u: URL) => {
    const t = tokenOk(u); if (t) return t;
    for (const [p, r] of Object.entries(overrides)) if (u.pathname.endsWith(p)) return r();
    if (u.pathname.endsWith("/client/clients")) return json({ Clients: clients, PaginationResponse: { TotalResults: 3 } });
    if (u.pathname.endsWith("/sale/transactions")) return json({ Transactions: txns, PaginationResponse: { TotalResults: 3 } });
    if (u.pathname.endsWith("/client/clientaccountbalances")) return json({ Clients: balances, PaginationResponse: { TotalResults: 2 } });
    return json({}, 404);
  };
  const now = new Date("2026-11-10T12:00:00Z");

  it("builds a complete snapshot: failed payment, later-paid failure dropped, balance-only client", async () => {
    const { f, calls } = mockFetch(handler());
    const s = await mindbodySource(createMindbodyClient(CFG, { fetch: f, sleep: noSleep }), { now }).snapshot();
    expect(s.complete).toBe(true);
    const by = new Map(s.records.map((r) => [r.client!.externalId, r.facts]));
    expect(by.get("1")!.failedPayments.map((p) => p.externalId)).toEqual(["mb:50"]);
    expect(by.get("2")!.failedPayments).toEqual([]);
    expect(by.get("3")).toEqual({ failedPayments: [], balanceOwedCents: 4000 });
    expect(calls.every((c) => (c.init.method ?? "GET") === "GET" || c.url.includes("/usertoken/issue"))).toBe(true);
  });

  it("missing balance permission: snapshot still works but is marked incomplete", async () => {
    const { f } = mockFetch(handler({ "/client/clientaccountbalances": () => json({ Message: "Forbidden" }, 403) }));
    const s = await mindbodySource(createMindbodyClient(CFG, { fetch: f, sleep: noSleep }), { now }).snapshot();
    expect(s.complete).toBe(false);
    expect(s.warnings.join(" ")).toMatch(/balances unavailable/i);
    expect(s.records.every((r) => r.facts.balanceOwedCents === null)).toBe(true);
  });

  it("client list outage fails the snapshot (so nothing changes)", async () => {
    const { f } = mockFetch(handler({ "/client/clients": () => json({}, 500) }));
    await expect(mindbodySource(createMindbodyClient(CFG, { fetch: f, sleep: noSleep, maxAttempts: 2 }), { now }).snapshot()).rejects.toMatchObject({ code: "server" });
  });
});

describe("capability gate", () => {
  it("nothing is marked verified, so live sync is not allowed", () => {
    expect(MINDBODY_CAPABILITIES.some((c) => c.verified)).toBe(false);
    expect(liveSyncAllowed()).toBe(false);
    expect(liveSyncAllowed(MINDBODY_CAPABILITIES.map((c) => ({ ...c, verified: true })))).toBe(true);
  });
});
