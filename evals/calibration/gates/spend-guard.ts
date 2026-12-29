import { addSpend, assertCanSpend, type LedgerState } from "../../spend/ledger.ts";

export interface SpendGuard {
  readonly ledger: LedgerState;
  readonly estimatedCostUsd: number;
  readonly runId: string;
  readonly category: string;
  readonly now?: () => string;
  readonly persist?: (state: LedgerState) => void;
}

export interface GuardedCallResult<T> {
  readonly output: T;
  readonly ledger: LedgerState;
  readonly recordedCostUsd: number;
}

function assertPositiveEstimate(estimatedCostUsd: number): void {
  if (!Number.isFinite(estimatedCostUsd) || estimatedCostUsd <= 0) {
    throw new Error(`Invalid estimatedCostUsd: ${String(estimatedCostUsd)} (must be a positive finite number)`);
  }
}

export async function callWithSpendGuard<Req, Res extends { readonly metadata: { readonly costUsd: number | null } }>(
  route: { readonly model: string; call(request: Req): Promise<Res> },
  request: Req,
  guard: SpendGuard,
): Promise<GuardedCallResult<Res>> {
  assertPositiveEstimate(guard.estimatedCostUsd);
  assertCanSpend(guard.ledger, guard.estimatedCostUsd);
  const at = guard.now?.() ?? new Date().toISOString();
  const reservedLedger = addSpend(guard.ledger, {
    at,
    runId: guard.runId,
    category: guard.category,
    costUsd: guard.estimatedCostUsd,
  });
  guard.persist?.(reservedLedger);

  const output = await route.call(request);
  const recordedCostUsd = output.metadata.costUsd ?? guard.estimatedCostUsd;
  const ledger = addSpend(guard.ledger, {
    at,
    runId: guard.runId,
    category: guard.category,
    costUsd: recordedCostUsd,
  });
  guard.persist?.(ledger);
  return { output, ledger, recordedCostUsd };
}
