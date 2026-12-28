import { AppError } from "@/lib/result";
import type { Insert, Query, Store } from "./store";
import type { TableName, Tables } from "./types";

/** Tables whose rows belong to one location (same list as migration 0022). */
const BY_LOCATION = new Set<TableName>(["rooms", "class_series", "class_sessions", "check_ins", "coach_availability", "inventory_items", "testing_events"]);
const BLOCKED = "That's at a location you're not assigned to.";

type Row = Record<string, unknown>;

/**
 * Which locations a person may work at, from the staff roles they hold at a
 * gym. Null means no limit: an owner, anyone with a role that isn't limited,
 * or someone with no staff role (members and parents train anywhere).
 */
export function allowedLocations(staffRows: readonly { role: string; location_ids: readonly string[] | null }[]): string[] | null {
  const staff = staffRows.filter((r) => r.role !== "member" && r.role !== "guardian");
  if (staff.length === 0 || staff.some((r) => r.role === "owner" || !r.location_ids)) return null;
  return [...new Set(staff.flatMap((r) => r.location_ids ?? []))];
}

/**
 * A store for someone limited to certain locations. The database enforces the
 * same rule for real gyms (migration 0022); this makes the demo behave the
 * same way and turns a database refusal into a plain message.
 * Rows with no location set are open to everyone, as in the database.
 */
export class LocationLimitedStore implements Store {
  readonly kind: Store["kind"];
  private readonly allowed: ReadonlySet<string>;
  constructor(private readonly inner: Store, allowed: readonly string[]) {
    this.kind = inner.kind;
    this.allowed = new Set(allowed);
  }

  private ok(location: unknown): boolean {
    return location == null || this.allowed.has(String(location));
  }
  private async sessionsOk(sessionIds: readonly string[]): Promise<Set<string>> {
    const ids = [...new Set(sessionIds)];
    const sessions = ids.length ? await this.inner.list("class_sessions", { where: { id: { in: ids } } }) : [];
    return new Set(sessions.filter((s) => this.ok(s.location_id)).map((s) => s.id));
  }
  private async visible<N extends TableName>(table: N, rows: Tables[N][]): Promise<Tables[N][]> {
    if (BY_LOCATION.has(table)) return rows.filter((r) => this.ok((r as unknown as Row).location_id));
    if (table === "class_bookings") {
      const okSessions = await this.sessionsOk(rows.map((r) => String((r as unknown as Row).session_id)));
      return rows.filter((r) => okSessions.has(String((r as unknown as Row).session_id)));
    }
    return rows;
  }
  private scoped(table: TableName): boolean {
    return BY_LOCATION.has(table) || table === "class_bookings";
  }
  private async assertWritable(table: TableName, row: Row): Promise<void> {
    if (BY_LOCATION.has(table) && !this.ok(row.location_id)) throw new AppError(BLOCKED, 403, "LOCATION_LIMITED");
    if (table === "class_bookings" && row.session_id && !(await this.sessionsOk([String(row.session_id)])).has(String(row.session_id))) throw new AppError(BLOCKED, 403, "LOCATION_LIMITED");
    if (table === "gym_users" && "location_ids" in row && row.location_ids !== undefined) throw new AppError("Only someone who isn't limited to a location can change location limits.", 403, "LOCATION_LIMITED");
  }

  async list<N extends TableName>(table: N, query?: Query<Tables[N]>): Promise<Tables[N][]> {
    if (!this.scoped(table)) return this.inner.list(table, query);
    // Filter first, then apply the limit, so "first 5" means the first 5 this person may see.
    const rows = await this.visible(table, await this.inner.list(table, query ? { ...query, limit: undefined } : query));
    return query?.limit ? rows.slice(0, query.limit) : rows;
  }
  async get<N extends TableName>(table: N, id: string): Promise<Tables[N] | null> {
    const row = await this.inner.get(table, id);
    return row && this.scoped(table) ? (await this.visible(table, [row]))[0] ?? null : row;
  }
  async first<N extends TableName>(table: N, query: Query<Tables[N]>): Promise<Tables[N] | null> {
    return (await this.list(table, { ...query, limit: 1 }))[0] ?? null;
  }
  async count<N extends TableName>(table: N, query?: Query<Tables[N]>): Promise<number> {
    return this.scoped(table) ? (await this.list(table, { where: query?.where })).length : this.inner.count(table, query);
  }
  async insert<N extends TableName>(table: N, row: Insert<Tables[N]>): Promise<Tables[N]> {
    await this.assertWritable(table, row as Row);
    return this.inner.insert(table, row);
  }
  async insertMany<N extends TableName>(table: N, rows: readonly Insert<Tables[N]>[]): Promise<Tables[N][]> {
    for (const r of rows) await this.assertWritable(table, r as Row);
    return this.inner.insertMany(table, rows);
  }
  private async assertMine(table: TableName, id: string, patch: Row): Promise<void> {
    if (table === "gym_users") return this.assertWritable(table, patch);
    if (!this.scoped(table)) return;
    if (!(await this.get(table, id))) throw new AppError(BLOCKED, 403, "LOCATION_LIMITED");
    await this.assertWritable(table, patch);
  }
  async update<N extends TableName>(table: N, id: string, patch: Partial<Tables[N]>): Promise<Tables[N]> {
    await this.assertMine(table, id, patch as Row);
    return this.inner.update(table, id, patch);
  }
  async updateIf<N extends TableName>(table: N, id: string, expect: Partial<Tables[N]>, patch: Partial<Tables[N]>): Promise<Tables[N] | null> {
    await this.assertMine(table, id, patch as Row);
    return this.inner.updateIf(table, id, expect, patch);
  }
  async remove<N extends TableName>(table: N, id: string): Promise<void> {
    await this.assertMine(table, id, {});
    return this.inner.remove(table, id);
  }
}

/** Wraps `store` when this person is limited to some locations at this gym; otherwise returns it unchanged. */
export function limitToLocations(store: Store, staffRows: readonly { role: string; location_ids: readonly string[] | null }[]): Store {
  const allowed = allowedLocations(staffRows);
  return allowed ? new LocationLimitedStore(store, allowed) : store;
}
