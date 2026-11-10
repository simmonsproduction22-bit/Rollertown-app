import { describe, expect, it } from "vitest";
import { canMoveTo, looksLikePan, parseMappingFile, requestLetter } from "@/lib/domain/card-migration";

describe("card migration rules", () => {
  it("moves forward only, can fail from any open step, and restarts from failed", () => {
    expect(canMoveTo("not_started", "requested")).toBe(true);
    expect(canMoveTo("received", "requested")).toBe(false);
    expect(canMoveTo("mapping", "mapping")).toBe(true);
    expect(canMoveTo("requested", "failed")).toBe(true);
    expect(canMoveTo("completed", "failed")).toBe(false);
    expect(canMoveTo("failed", "requested")).toBe(true);
    expect(canMoveTo("failed", "completed")).toBe(false);
  });

  it("detects card numbers with a Luhn check", () => {
    expect(looksLikePan("4242 4242 4242 4242")).toBe(true);
    expect(looksLikePan("4242424242424241")).toBe(false);
    expect(looksLikePan("12345")).toBe(false);
  });

  it("refuses files with card number columns or values", () => {
    expect(parseMappingFile(["client_id", "card_number"], [{ client_id: "1", card_number: "x" }]).containsCardData).toBe(true);
    expect(parseMappingFile(["client_id", "stripe_customer_id", "notes"], [{ client_id: "1", stripe_customer_id: "cus_1", notes: "4000-0566-5566-5556" }]).containsCardData).toBe(true);
  });

  it("parses Stripe mapping files with header aliases and reports bad rows", () => {
    const r = parseMappingFile(["Old Customer ID", "New Customer ID", "Card ID New", "Email"], [
      { "Old Customer ID": "A1", "New Customer ID": "cus_123", "Card ID New": "card_9", Email: "Ana@Example.com" },
      { "Old Customer ID": "A1", "New Customer ID": "cus_124", "Card ID New": "card_8", Email: "" },
      { "Old Customer ID": "A2", "New Customer ID": "bogus", "Card ID New": "", Email: "" },
      { "Old Customer ID": "A3", "New Customer ID": "", "Card ID New": "", Email: "x@y.co" },
    ]);
    expect(r.rows).toEqual([{ row: 2, source_customer_id: "A1", stripe_customer_id: "cus_123", stripe_payment_method_id: "card_9", email: "ana@example.com" }]);
    expect(r.errors.map((e) => e.row)).toEqual([3, 4, 5]);
    expect(parseMappingFile(["email"], []).errors[0].message).toMatch(/old customer ID/);
  });

  it("writes a letter that asks for a direct transfer to Stripe, never to the gym", () => {
    const t = requestLetter({ gymName: "Test Gym", gymEmail: "owner@test.gym", gymPhone: null, source: "mindbody", processor: null, stripeAccountId: null, cardsExpected: 40, date: "2026-11-10" });
    expect(t).toContain("Test Gym");
    expect(t).toContain("about 40 cards");
    expect(t).toContain("directly to Stripe");
    expect(t).toContain("do not send card numbers to us");
    expect(t).toContain("[add your Stripe account ID");
  });
});
