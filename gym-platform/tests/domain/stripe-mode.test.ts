import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { stripeKeyMode } from "@/lib/env";

describe("Stripe test-mode guard", () => {
  it("accepts only test keys", () => {
    expect(stripeKeyMode("")).toBe("none");
    expect(stripeKeyMode("sk_test_abc")).toBe("test");
    expect(stripeKeyMode("rk_test_abc")).toBe("test");
    expect(stripeKeyMode("sk_live_abc")).toBe("live");
    expect(stripeKeyMode("pk_test_abc")).toBe("invalid");
  });
});
