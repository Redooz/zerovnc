import { addSpend, assertCanSpend, type LedgerState } from "../../spend/ledger.ts";

export interface SpendGuard {
  readonly ledger: LedgerState;
  readonly estimatedCostUsd: number;
  readonly runId: string;
  readonly category: string;
  readonly now?: () => string;
}

export interface GuardedCallResult<T> {
  readonly output: T;
  readonly ledger: LedgerState;
  readonly recordedCostUsd: number;
}

export async function callWithSpendGuard<Req, Res extends { readonly metadata: { readonly costUsd: number | null } }>(
  route: { readonly model: string; call(request: Req): Promise<Res> },
  request: Req,
  guard: SpendGuard,
): Promise<GuardedCallResult<Res>> {
  assertCanSpend(guard.ledger, guard.estimatedCostUsd);
  const output = await route.call(request);
  const recordedCostUsd = output.metadata.costUsd ?? guard.estimatedCostUsd;
  const ledger = addSpend(guard.ledger, {
    at: guard.now?.() ?? new Date().toISOString(),
    runId: guard.runId,
    category: guard.category,
    costUsd: recordedCostUsd,
  });
  return { output, ledger, recordedCostUsd };
}
