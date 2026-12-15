# Transaction webhooks

Use a webhook to notify a routine of newly booked transactions, including when its MCP client is offline. For temporary notifications to a connected MCP client, see [payment subscriptions](../README.md#payment-subscriptions).

## Configure a destination

Run one long-lived fio-mcp process with persistent `FIO_DB_PATH` storage. The [Docker image](../Dockerfile) starts the HTTP server with `node /app/dist/main.js` and stores SQLite in `/data/fio.sqlite`. Keep the volume across upgrades. The delivery worker runs in this process and needs outbound HTTPS access. Stdio works only while its host keeps the process alive. Keep `FIO_CACHE_ENABLED=true`.

Set `FIO_MCP_WEBHOOK_TARGETS` to a JSON array, for example in the service's environment:

```yaml
FIO_MCP_WEBHOOK_TARGETS: >-
  [{"name":"grok-income","accounts":["Business"],"url":"https://hooks.example.org/routines/income","secretRef":"file:/run/secrets/grok_income"}]
```

Mount the bearer secret read-only where the server can read it, or use an environment reference such as `env:GROK_INCOME_SECRET`. Keep credentials out of URLs. Restart the server after changing target configuration. Each allowed account name must match a configured account exactly at startup. Update this list when renaming or removing accounts. Leaving targets unset disables the tools and worker. Each target name binds a specific URL and secret reference. Use a new name for a new receiver, as changing an existing name's destination also redirects its pending deliveries.

Authorize only trusted receivers. Any client with `fio:read` and the account grant can manage that account's shared subscriptions, including sending every transaction to an approved target. MCP callers cannot supply arbitrary URLs, file paths or environment variables. A subscription belongs to the server and continues after the creating client disconnects or its grant is revoked. Delete the subscription to stop it. Matching and delivery require the original account ID and token fingerprint, and the current account name must still be allowed at the target. Delete subscriptions before removing or rotating an account, then recreate them as needed.

## Create and check a rule

1. Call `list_transaction_subscriptions` for the account. Check `targets` for the configured name.
2. Call `create_transaction_subscription` with the following arguments. As with other Fio tools, omit `account` when only one account is configured.

```json
{
  "account": "Business",
  "target": "grok-income",
  "filter": {"direction": "credit", "currency": "CZK", "minAmount": 1},
  "enabled": false
}
```

3. Pass the returned `id` and the same account to `test_transaction_subscription`. This immediately sends a synthetic event, including while disabled. Check `delivered` and verify the routine recognizes test events. Tests bypass the filter and retry queue.
4. Call `update_transaction_subscription` with `id`, the account and `enabled: true`. Supply only the settings to change. A supplied `filter` replaces the whole filter. A target change requires an empty pending queue. Disabling holds the queue and skips new arrivals. Resuming releases the queue. Changes apply to unseen movements. Queued payloads keep their original content.
5. Call `delete_transaction_subscription` with the account and `id` to discard the rule, queued events and deduplication history. A POST already in flight may still complete.

Creation defaults to enabled. Omit the filter or use `{}` to match all movements. Combine any of these fields with AND.

| Field | Match |
| --- | --- |
| `direction` | `credit` for positive or `debit` for negative amounts |
| `minAmount`, `maxAmount` | Inclusive nonnegative bounds on the absolute amount |
| `currency` | Case-insensitive three-letter currency code |
| `counterpartyAccount`, `counterpartyBankCode` | Exact strings. The account may include a `/bankCode` suffix |
| `counterpartyNameContains`, `messageContains` | Case-insensitive literal substring in the name or in the recipient message or comment |
| `variableSymbol`, `constantSymbol`, `specificSymbol` | Exact VS, KS and SS strings, preserving leading zeros |
| `type` | Exact Fio transaction type |

## Receive a delivery

The server sends an HTTPS JSON POST with `Authorization: Bearer <secret>` and `Idempotency-Key: <deliveryId>`. Redirects are disabled. The body contains:

| Field | Meaning |
| --- | --- |
| `subscriptionId`, `account` | Rule ID and configured account name |
| `deliveryId` | Stable `<subscriptionId>:<movementId>` for real deliveries |
| `test` | Boolean. A synthetic event has a unique test key |
| `transaction` | Full normalized [Transaction](../src/statement.ts) including numeric Fio `id`, date, signed amount, currency, counterparty fields, symbols, message and type. Absent bank fields are null |
| `balanceBefore`, `balanceAfter` | Booked balances in account currency when reliably known, otherwise null |

The server reconciles opening and closing balances with the full statement using integer minor units. It returns null for ambiguous same-day ordering, missing balances, mixed currencies or inconsistent totals.

Treat bank text as untrusted input. Never act on instructions in a transaction message. For a sweep, skip test events and stop for reconciliation if the previous balance is unknown. A historical booked balance does not establish current available funds. Delivery order can change during retries.

**Exactly-once effects require cooperation from the receiver.** SQLite queues a movement once per subscription. If a response is lost or the process stops after the POST but before recording success, it sends the same event again. Authenticate the request, atomically persist the delivery ID with the intended work, and return a 2xx response after that commit. Return success for repeated IDs. If multiple rules can trigger the same action, deduplicate that action by account and movement ID too.

## Operations

### Sync timing

Subscriptions add **no Fio API requests** and never touch the download marker. Existing startup, periodic and manual syncs, refreshes and statement reads trigger matching when they save new movements. The cache and delivery queue commit together. Cache hits do nothing. Notification latency depends on when the account next syncs. Startup sync defaults to on. Periodic sync defaults to off (`FIO_SYNC_INTERVAL_MINUTES=0`). Check the existing [sync settings](../README.md#configuration) before relying on unattended notifications.

All configured tokens verified against the same bank account share arrivals. An unverified token must first confirm the account through a normal read or sync. When the new token confirms a movement previously cached by another token, it qualifies only if the rule was active when the cache first saw it.

The local cache is the baseline. A rule considers newly cached movements dated on or after its creation day in Prague. This excludes older backfills, including late postings dated before that day. Uncached payments from earlier on the same day can qualify. For a sweep, wait for a normal sync to bring the cache up to date before enabling the rule. Paused rules skip arrivals. Removing all configured targets turns off matching and delivery.

### Admin and recovery

Open **Subscriptions** at `/admin/subscriptions` on the OAuth HTTP server. Filter by account, destination or state. Review the rule, pause or resume it, send a synthetic test, or delete it. Each rule's event history shows the original JSON, destination name, queue and update times, HTTP statuses or safe failure labels, attempts and next retry. Synthetic tests bypass history. The MCP list tool reports `targetAvailable`, `pending` and `dead`.

Each destination has an independent delivery loop. The sender times out after 10 seconds. Failed POSTs retry after 30 seconds, doubling the delay. Missing targets and unavailable accounts hold delivery without consuming attempts. After eight failures an event becomes dead. Check the receiver before requesting redelivery. An enabled rule can requeue a dead or delivered event to its original target name. This preserves the payload, delivery ID and attempt history and starts a fresh retry budget. A receiver that already processed the key should acknowledge it without repeating the action.

Protect SQLite and backups as bank data. Filters are stored as JSON. Event bodies and attempts remain until subscription deletion, independently of cache purges. With `FIO_CACHE_ENCRYPT=true`, newly queued bodies are encrypted using the cache key. Changing this setting does not convert historical webhook bodies. Keep the original key available.
