/**
 * What this integration assumes about the Mindbody Public API, and whether each
 * assumption has been checked against a real Mindbody sandbox.
 *
 * Nothing here has been verified yet: the build environment could not reach
 * Mindbody's developer docs or API. Names come from Mindbody's public API v6
 * as commonly documented and MUST be confirmed on a sandbox site before live
 * sync is allowed. The checklist is in docs/MINDBODY_SETUP.md. Mark an entry
 * verified only after you have seen it work, and note where and when.
 *
 * Live sync (writes to this app's data) is refused while any REQUIRED entry is
 * unverified. Dry runs are allowed: they only read from Mindbody and record
 * what a live run would have done.
 */
export interface MindbodyCapability {
  id: string;
  label: string;
  /** Method and path relative to MINDBODY_BASE_URL, as assumed. */
  endpoint: string;
  usedFor: string;
  required: boolean;
  verified: boolean;
  /** How it was verified (who, sandbox site, date), or what to check. */
  note: string;
}

export const MINDBODY_CAPABILITIES: readonly MindbodyCapability[] = [
  { id: "auth.headers", label: "API key + site id headers", endpoint: "Api-Key, SiteId headers on every call", usedFor: "Identifying the developer account and the gym's site", required: true, verified: false, note: "Confirm a call with only these headers reaches the sandbox site." },
  { id: "auth.staff_token", label: "Staff user token", endpoint: "POST /usertoken/issue", usedFor: "Reading client contact and sales data as a staff member", required: true, verified: false, note: "Confirm the request body field names, the token field in the response, and its lifetime." },
  { id: "clients.list", label: "List clients (paged)", endpoint: "GET /client/clients (Limit, Offset)", usedFor: "Names, phones, emails, active status, stable client id", required: true, verified: false, note: "Confirm paging fields (PaginationResponse.TotalResults), the stable id field (UniqueId vs Id), and the messaging-consent fields." },
  { id: "sales.transactions", label: "Sale transactions with status", endpoint: "GET /sale/transactions (StartSaleDateTime, EndSaleDateTime)", usedFor: "Confirmed failed/declined payments, last successful payment", required: true, verified: false, note: "Confirm this endpoint is enabled for the site, that declined autopays appear here, and the exact Status values." },
  { id: "clients.account_balances", label: "Client account balances", endpoint: "GET /client/clientaccountbalances (ClientIds)", usedFor: "Overdue balances (kept separate from failed payments)", required: false, verified: false, note: "Confirm the endpoint, the batch size for ClientIds, and which sign means the client owes money." },
  { id: "clients.memberships", label: "Active memberships per client", endpoint: "GET /client/activeclientmemberships", usedFor: "Membership type on the dashboard", required: false, verified: false, note: "Not called yet. One call per client; add only after confirming rate limits allow it." },
  { id: "webhooks.client_updated", label: "Webhooks (client.updated)", endpoint: "Mindbody Webhooks API subscription", usedFor: "Faster contact updates", required: false, verified: false, note: "Not used. Sync is polling only until the webhook payload, signature scheme and subscription process are confirmed." },
];

export function unverifiedRequired(caps: readonly MindbodyCapability[] = MINDBODY_CAPABILITIES): MindbodyCapability[] {
  return caps.filter((c) => c.required && !c.verified);
}

export function liveSyncAllowed(caps: readonly MindbodyCapability[] = MINDBODY_CAPABILITIES): boolean {
  return unverifiedRequired(caps).length === 0;
}
