/**
 * Fahrenheit Tire — the POS adapter registry.
 *
 * Which point-of-sale system this shop will run has not been decided. That is
 * a configuration question, not an architecture one: `POS_ADAPTER` names an
 * adapter in the registry below, and everything else in the codebase talks to
 * the `PosAdapter` interface in `./types`.
 *
 * Today exactly one adapter is registered — the null adapter, which accepts
 * every event, records it in `pos_sync_log`, and delivers it nowhere. It is
 * not a stub: it is the correct behaviour for a shop with no POS connected,
 * and it keeps the outbox draining so the queue does not silently grow to
 * thousands of rows before anyone has signed a contract with a vendor.
 *
 * Adding a real adapter is one file plus one `registerPosAdapter` call. There
 * is a worked example in docs/POS-INTEGRATION.md.
 */

import type {
  PosAdapter,
  PosAdapterContext,
  PosCapabilities,
  PosHealthReport,
  PosOutboundEvent,
  PosPushResult,
} from "./types";

/* ────────────────────────────────────────────────────────────────────────────
   The null adapter
   ──────────────────────────────────────────────────────────────────────────*/

const NULL_CAPABILITIES: PosCapabilities = {
  push: ["product", "customer", "order", "inventory_movement"],
  pull: [],
  webhooks: false,
  returnsExternalRef: false,
};

/**
 * Accepts everything, delivers nothing, writes the attempt down.
 *
 * It returns `skipped` rather than `ok` on purpose. `ok` would mean the POS
 * has the record, which would let `drain()` stamp an `external_ref` and flip
 * `sync_state` to `synced` — a lie that would then have to be unpicked the
 * day a real POS arrives. `skipped` drains the row and leaves every entity
 * `local`, so the first backfill after go-live still sends everything.
 */
class NullPosAdapter implements PosAdapter {
  readonly id = "null";
  readonly label = "Null adapter — records only, delivers nothing";
  readonly capabilities = NULL_CAPABILITIES;

  async health(): Promise<PosHealthReport> {
    return {
      ok: true,
      status: "not_configured",
      message:
        "No POS is connected. Events are recorded in pos_sync_log and discarded. " +
        "Set POS_ADAPTER once the client names their system.",
      checkedAt: new Date().toISOString(),
      latencyMs: 0,
    };
  }

  async push(event: PosOutboundEvent, context: PosAdapterContext): Promise<PosPushResult> {
    const message = `No POS configured — ${event.entity} ${event.operation} recorded, not delivered.`;

    context.recordSyncLog({
      direction: "push",
      entity: event.entity,
      entityId: event.entityId,
      externalRef: event.data.externalRef,
      operation: event.operation,
      status: "skipped",
      message,
      payload: event.data,
      durationMs: 0,
      outboxId: context.outboxId,
      occurredAt: context.now,
    });

    return { outcome: "skipped", message, logged: true };
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   Registry
   ──────────────────────────────────────────────────────────────────────────*/

// Next's dev server re-evaluates modules on every HMR pass; without a global
// the registry would be rebuilt underneath a request that is mid-drain.
const globalForPos = globalThis as unknown as {
  __fahrenheitPosAdapters?: Map<string, PosAdapter>;
};

const registry: Map<string, PosAdapter> =
  globalForPos.__fahrenheitPosAdapters ?? new Map<string, PosAdapter>();

if (process.env.NODE_ENV !== "production") {
  globalForPos.__fahrenheitPosAdapters = registry;
}

export function registerPosAdapter(adapter: PosAdapter): void {
  registry.set(adapter.id, adapter);
}

export function listPosAdapters(): PosAdapter[] {
  return [...registry.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function getRegisteredAdapter(id: string): PosAdapter | null {
  return registry.get(id) ?? null;
}

registerPosAdapter(new NullPosAdapter());

/** The id every deployment falls back to. */
export const NULL_ADAPTER_ID = "null";

/* ────────────────────────────────────────────────────────────────────────────
   Resolution
   ──────────────────────────────────────────────────────────────────────────*/

export interface PosAdapterResolution {
  adapter: PosAdapter;
  /** What `POS_ADAPTER` asked for. */
  requestedId: string;
  /** Set when the requested adapter is not registered and we fell back. */
  problem: string | null;
  registeredIds: string[];
}

/**
 * Resolve the configured adapter.
 *
 * A misconfigured `POS_ADAPTER` falls back to the null adapter and reports the
 * problem rather than throwing. Throwing would take down the storefront over
 * a typo in an environment variable for a system that is not connected yet;
 * the fallback keeps the shop selling, and the problem is on the admin page
 * and the health endpoint where an operator will actually see it.
 */
export function resolvePosAdapter(): PosAdapterResolution {
  const requestedId = (process.env.POS_ADAPTER ?? NULL_ADAPTER_ID).trim().toLowerCase();
  const registeredIds = listPosAdapters().map((adapter) => adapter.id);
  const found = registry.get(requestedId);

  if (found) {
    return { adapter: found, requestedId, problem: null, registeredIds };
  }

  const fallback = registry.get(NULL_ADAPTER_ID);
  if (!fallback) {
    // Unreachable: the null adapter is registered at module load.
    throw new Error("No POS adapter is registered, not even the null adapter.");
  }

  return {
    adapter: fallback,
    requestedId,
    problem: `POS_ADAPTER is "${requestedId}", which is not registered. Registered: ${registeredIds.join(", ")}. Falling back to "${NULL_ADAPTER_ID}".`,
    registeredIds,
  };
}

/** The adapter in use right now. */
export function getPosAdapter(): PosAdapter {
  return resolvePosAdapter().adapter;
}

/** True when the adapter can push this entity at all. */
export function adapterSupportsPush(adapter: PosAdapter, entity: string): boolean {
  return (adapter.capabilities.push as readonly string[]).includes(entity);
}
