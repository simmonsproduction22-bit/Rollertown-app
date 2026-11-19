import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async (orig) => {
  const real = await orig<typeof import("@/lib/env")>();
  const over: Record<string, unknown> = { smsProvider: "twilio", twilioSid: `AC${"1".repeat(32)}`, twilioToken: "test-token" };
  return { ...real, env: new Proxy(real.env, { get: (t, k) => (typeof k === "string" && k in over ? over[k] : (t as Record<string | symbol, unknown>)[k]) }) };
});
import { smsProvider } from "@/lib/messaging/sms";

afterEach(() => vi.unstubAllGlobals());

describe("Twilio message status lookup", () => {
  it("fetches the Message resource and returns its status and error code", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: "undelivered", error_code: 30006 }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const sid = `SM${"a".repeat(32)}`;
    expect(await smsProvider().fetchStatus(sid)).toEqual({ status: "undelivered", errorCode: "30006" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/AC${"1".repeat(32)}/Messages/${sid}.json`);
    expect((init.headers as Record<string, string>).Authorization).toMatch(/^Basic /);
  });

  it("never calls Twilio for an id that isn't a message SID, and gives up on errors", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await smsProvider().fetchStatus("stub_1234")).toBeNull();
    expect(await smsProvider().fetchStatus("../Calls")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await smsProvider().fetchStatus(`SM${"b".repeat(32)}`)).toBeNull();
  });
});
