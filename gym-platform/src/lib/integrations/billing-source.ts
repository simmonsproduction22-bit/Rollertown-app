/**
 * A billing source reports members and their billing problems. The sync engine
 * (src/lib/services/billing-sync.ts) only talks to this interface, so the
 * dashboard and outreach work the same whether the data comes from this app's
 * own payments or from Mindbody.
 */
import type { BillingSourceName } from "@/lib/data/types";
import type { SourceSnapshot } from "@/lib/domain/billing-sync";

export interface BillingSource {
  readonly name: BillingSourceName;
  /** Read-only. Must never write to the source system. */
  snapshot(): Promise<SourceSnapshot>;
}

export type { SourceClient, SourceRecord, SourceSnapshot } from "@/lib/domain/billing-sync";
