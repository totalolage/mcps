import { randomUUID } from "node:crypto";
import { Clock, Effect, Option, Schedule } from "effect";
import { Accounts } from "../accounts.js";
import { pragueDateOf } from "../cache/dates.js";
import { makeCachedData, Transactions } from "../cache/service.js";
import { PaymentControls } from "../payment-controls.js";
import type { AccountAdmin } from "./accounts.js";
import { FIO_BANK_CODE, submitProbe } from "./payment-probe.js";

const MAX_OVERDUE_MS = 60 * 60_000;

export const makeProbeWorker = Effect.fn("TokenProbes.make")(function* (admin: AccountAdmin) {
  const { probes } = admin;
  const accounts = yield* Accounts;
  const cache = yield* Transactions;
  const store = yield* makeCachedData();
  const payments = yield* PaymentControls;

  const run = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const job of yield* probes.due(now)) {
      const current = Effect.map(accounts.list, (list) =>
        list.find((a) => a.id === job.account_id && a.tokenFingerprint === job.token_fingerprint),
      );
      const account = yield* current;
      if (!account || now - job.due_at >= MAX_OVERDUE_MS) {
        yield* probes.skip(job);
        continue;
      }

      // Prefer a binding from startup sync. If it failed during activation,
      // verify the payer from today's statement, never from free text.
      const payer = yield* Effect.gen(function* () {
        const binding = yield* store.binding(account.tokenFingerprint);
        if (Option.isSome(binding)) {
          const cached = yield* store.account(binding.value.accountKey);
          if (Option.isSome(cached)) return cached.value;
        }
        const today = pragueDateOf(now);
        const live = yield* cache.transactions(account, { from: today, to: today }, "fio");
        return live.source === "fio" ? live.info : undefined;
      }).pipe(Effect.orElseSucceed(() => undefined));

      // Serialize dispatch with account edits. A changed target cancels pending
      // jobs in the same transaction, so the claim will fail for stale work.
      yield* admin.exclusive(
        Effect.gen(function* () {
          const target = yield* probes.claim(job);
          if (target === undefined) return;
          if (
            !target ||
            (yield* Clock.currentTimeMillis) - job.due_at >= MAX_OVERDUE_MS ||
            !(yield* current) ||
            !payer?.accountId ||
            payer.bankId !== FIO_BANK_CODE ||
            payer.currency !== "CZK" ||
            (account.configuredAccountNumber && account.configuredAccountNumber !== payer.accountId) ||
            (account.configuredCurrency && account.configuredCurrency !== payer.currency)
          ) {
            yield* probes.finish(job, "skipped");
            return;
          }
          const outcome = yield* probes.uploading(
            job,
            submitProbe(
              payments,
              account,
              { accountNumber: payer.accountId, currency: payer.currency },
              target,
              `probe-${randomUUID()}`,
            ),
          );
          yield* probes.finish(job, outcome);
        }),
      );
    }
  });
  return {
    run,
    loop: Effect.repeat(
      run.pipe(Effect.catch(() => Effect.logWarning("Could not process token payment checks."))),
      Schedule.spaced("5 seconds"),
    ),
  };
});
