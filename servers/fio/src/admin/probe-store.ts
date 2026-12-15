import { Clock, Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { AccountStoreError } from "../account-store.js";
import type { ProbeOutcome } from "./payment-probe.js";

export const ACTIVATION_MS = 5 * 60_000;
export type ProbeStatus = "pending" | "uploading" | ProbeOutcome;

interface Probe {
  readonly token_fingerprint: string;
  readonly account_id: string;
  readonly due_at: number;
  readonly status: ProbeStatus;
}

export function probeStore(sql: SqlClient.SqlClient) {
  const target = sql<{ value: string }>`SELECT value FROM server_settings WHERE key='payment_probe_target'`.pipe(
    Effect.map((rows) => rows[0]?.value ?? ""),
  );
  const save = (recipient: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        if ((yield* target) === recipient) return;
        yield* sql`UPDATE token_probes SET status='skipped' WHERE status='pending'`;
        yield* sql`
          INSERT INTO server_settings (key,value,updated_at)
          VALUES ('payment_probe_target', ${recipient}, ${yield* Clock.currentTimeMillis})
          ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
        `;
      }),
    );
  const skipAccount = (id: string) => sql`
    UPDATE token_probes SET status='skipped' WHERE account_id=${id} AND status='pending'
  `;
  // Called in the same transaction as the account edit. A stale form may
  // save a token, but must never trigger a payment to a different target.
  const schedule = Effect.fn("TokenProbes.schedule")(function* (id: string, displayedTarget: string) {
    yield* skipAccount(id);
    if (!displayedTarget || displayedTarget !== (yield* target)) return;
    yield* sql`INSERT INTO token_probes (token_fingerprint,account_id,due_at,status)
      SELECT token_fingerprint, account_id, token_updated_at + ${ACTIVATION_MS}, 'pending'
      FROM fio_accounts WHERE account_id=${id}
      ON CONFLICT(token_fingerprint) DO UPDATE SET
        account_id=excluded.account_id, due_at=excluded.due_at, status='pending'
      WHERE token_probes.status IN ('pending','skipped')`;
  });
  const skip = (job: Probe) => sql`
    UPDATE token_probes SET status='skipped' WHERE token_fingerprint=${job.token_fingerprint} AND status='pending'
        AND account_id=${job.account_id} AND due_at=${job.due_at}
  `;
  const due = (now: number) => sql<Probe>`
    SELECT * FROM token_probes WHERE status='pending' AND due_at<=${now} ORDER BY due_at
  `;
  // Claim before uploading. A crash or uncertain upload stays unknown
  // and cannot trigger a second payment when the server restarts.
  const claim = (job: Probe) =>
    sql<{ recipient: string | null }>`
      UPDATE token_probes SET status='unknown'
      WHERE token_fingerprint=${job.token_fingerprint} AND status='pending'
        AND account_id=${job.account_id} AND due_at=${job.due_at}
        AND EXISTS (SELECT 1 FROM fio_accounts WHERE account_id=${job.account_id} AND token_fingerprint=${job.token_fingerprint})
      RETURNING (SELECT value FROM server_settings WHERE key='payment_probe_target') AS recipient
    `.pipe(Effect.map((rows) => rows[0]?.recipient));
  const finish = (job: Probe, outcome: ProbeOutcome) => sql`
    UPDATE token_probes SET status=${outcome} WHERE token_fingerprint=${job.token_fingerprint}
  `;
  // Keep the durable unknown state on interruption. Only this process knows
  // which uploads are still running.
  const active = new Set<string>();
  const uploading = (job: Probe, submit: Effect.Effect<ProbeOutcome>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => active.add(job.token_fingerprint)),
      () => submit,
      () => Effect.sync(() => active.delete(job.token_fingerprint)),
    );
  const statuses = sql<Probe>`
    SELECT p.* FROM token_probes p JOIN fio_accounts a ON p.token_fingerprint=a.token_fingerprint
  `.pipe(
    Effect.map(
      (rows) =>
        new Map<string, ProbeStatus>(
          rows.map((row) => [row.token_fingerprint, active.has(row.token_fingerprint) ? "uploading" : row.status]),
        ),
    ),
  );
  return { target, save, schedule, skip, due, claim, finish, uploading, statuses };
}

export const probeFailure = () => new AccountStoreError({ operation: "update the payment rights check" });
