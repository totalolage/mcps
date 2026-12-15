# Transaction webhooks

Use a webhook to notify a routine of newly booked transactions, including when its MCP client is offline. For temporary notifications to a connected MCP client, see [payment subscriptions](../README.md#payment-subscriptions).

## Configure a destination

Run one long-lived fio-mcp process with persistent `FIO_DB_PATH` storage. The [Docker image](../Dockerfile) starts the HTTP server with `node /app/dist/main.js` and stores SQLite in `/data/fio.sqlite`. Keep the volume across upgrades. The delivery worker runs in this process and needs outbound HTTPS access. Stdio works only while its host keeps the process alive. Keep `FIO_CACHE_ENABLED=true`.

With HTTP and OAuth, authorize a trusted client once with `fio:read`, **`fio:webhooks`** and the relevant accounts. Existing clients must reconnect to request the extra permission. The client can then create and change destinations at runtime. No per-destination server configuration or restart is needed. The client can forward every matching transaction, so grant this only to clients you trust with bank data.

Only the original OAuth grant can manage its subscriptions over MCP. The server checks authorization before matching and sending. Disconnecting leaves the subscription running while the grant is live. For unattended routines, have the client refresh its authorization before the 30-day refresh token expires and keep the rotated token. Webhook delivery does not renew the grant. Revoking or expiring the grant stops it, including pending retries. A new authorization has a different grant ID. Use the admin tab to inspect and remove abandoned rules. Token replacement or removal of the bank account also stops delivery.

The server encrypts the URL and credentials in SQLite using the existing OAuth data key. Trusted stdio clients share a local identity and need `FIO_MCP_DATA_KEY_FILE` for client-defined destinations. Unauthenticated HTTP does not accept client-defined destinations. Keep the data key stable across restarts.

## Create and check a rule

1. Call `list_transaction_subscriptions` for the account. Check that `clientEndpoints` is true. Generate a unique signing key per receiver in your client or secret manager. Use `whsec_` followed by standard base64 of 32 random bytes. Share it securely with the receiver. Supply secrets programmatically through a trusted client with argument logging disabled. The server never returns them, but MCP request arguments are visible to the client. Keep secrets out of chat and URLs.
2. Call `create_transaction_subscription` with the following arguments. As with other Fio tools, omit `account` when only one account is configured.

```json
{
  "account": "Business",
  "endpoint": {
    "url": "https://hooks.example.org/routines/income",
    "signingSecret": "<insert receiver-specific whsec_ key>",
    "bearerToken": "<insert routine token if required>",
    "signatureScheme": "standard"
  },
  "filter": {"direction": "credit", "currency": "CZK", "minAmount": 1},
  "enabled": false
}
```

3. Omit `bearerToken` for signature-only delivery. Use a separate bearer secret for receivers such as Grok. The server rejects non-public addresses and redirects for client destinations. Pass the returned `id` and the same account to `test_transaction_subscription`. This immediately sends a synthetic event, including while disabled. Check `delivered` and verify the routine recognizes test events. Tests bypass the filter and retry queue. `signatureScheme` is optional and defaults to `"standard"`; omit it for Standard Webhooks receivers. Set it to `"stripe"` only for a receiver that specifically verifies the `t=<ts>,v1=<hex>` format described below. Rotating the scheme on the same URL keeps the destination identity: pass the whole `endpoint` with the new scheme to `update_transaction_subscription`.
4. Call `update_transaction_subscription` with `id`, the account and `enabled: true`. Supply only the settings to change. A supplied `filter` replaces the whole filter. To rotate credentials, supply the whole `endpoint` with the same URL. Omitting the bearer token in a replacement removes it. A URL change requires an empty pending queue and creates a new destination identity. Events from the previous identity cannot be replayed to the new URL. Disabling holds the queue and skips new arrivals. Resuming releases the queue. Changes apply to unseen movements. Queued payloads keep their original content.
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

## Optional operator-managed destinations

If the client should use a preconfigured receiver, use `"target": "grok-income"` in place of `endpoint`. Only the operator can define file and environment references. The optional `FIO_MCP_WEBHOOK_TARGETS` setting accepts a JSON array.

```yaml
FIO_MCP_WEBHOOK_TARGETS: >-
  [{"name":"grok-income","accounts":["Business"],"url":"https://hooks.example.org/routines/income","secretRef":"file:/run/secrets/grok_income","signingSecretRef":"env:GROK_INCOME_SIGNING_KEY"}]
```

For these named targets, configure separate bearer and signing secrets and exact account names. Restart after changing the target definitions. Use a new name for a new receiver, as changing an existing name's URL would redirect its queued deliveries. Earlier preview rules without an owner are paused on upgrade. Inspect them in admin before resuming or replacing them.

## Receive and verify a delivery

Every HTTPS POST, including a test or redelivery, defaults to [Standard Webhooks v1](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md). Use a compatible verifier with the raw request body and the pre-shared signing key. Authenticate the optional `Authorization: Bearer <token>` separately. The following headers accompany the JSON body.

| Header | Value |
| --- | --- |
| `webhook-id`, `Idempotency-Key` | Stable delivery ID |
| `webhook-timestamp` | Attempt time in Unix seconds, recomputed on retry |
| `webhook-signature` | Standard: `v1,` + base64 HMAC-SHA256. Stripe: `t=<unix>,v1=<hex HMAC-SHA256>` |

For manual verification under the default `"standard"` scheme, strip `whsec_` and base64-decode the key. Compute the MAC over the UTF-8 bytes of `<webhook-id>.<webhook-timestamp>.` followed by the **exact body bytes**. Compare in constant time, reject stale or future timestamps outside a short tolerance and deduplicate by ID. Only parse and act on the event after verification. A bearer-only routine may ignore the signature. To enforce verification in that case, place a verifying receiver in front of it.

### Stripe-format signatures (`signatureScheme: "stripe"`)

For receivers such as some Grok routines that expect a Stripe-style `webhook-signature`, set `endpoint.signatureScheme` to `"stripe"` on create or update. The server then sends the same JSON body and the same `webhook-id`, `Idempotency-Key` and `webhook-timestamp` headers, but changes only `webhook-signature` to:

```
webhook-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">
```

Verifiers must only need `webhook-signature`: `webhook-id` and `webhook-timestamp` stay available for idempotency and debugging, but the `t=` field inside the signature is authoritative. The HMAC key is the sender's secret used as a raw string — the full `whsec_...` value as stored, taken as UTF-8 bytes, **not** the base64-decoded suffix. Compute HMAC-SHA256 over the UTF-8 bytes of `<t>.` followed by the **exact body bytes**, hex-encode, compare in constant time, and reject stale or future timestamps outside a short tolerance.

### Payload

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

An enabled rule with a live grant, a matching account and an available destination starts background polling even when `FIO_SYNC_INTERVAL_MINUTES=0`. That setting controls the optional full incremental sync for all tokens. You can leave it at zero for unattended delivery. The worker checks local subscription state every two seconds. Pause, deletion, a missing destination or lost authorization removes the rule from polling demand. Delivery attempts already in flight may finish.

All webhook rules and connected MCP payment listeners for one token share a single read-only `/periods` poll covering the most recent seven Prague calendar days. It leaves the download marker untouched. The interval is twice `FIO_RATE_LIMIT_INTERVAL_MS`, normally one minute. Interactive tools get priority. A successful current refresh restarts the timer. Repeated failures double the delay up to 32 intervals. Rate limits, retries and slow receivers can add latency.

Startup sync, manual syncs, refreshes and live statement reads also trigger matching when they save new movements. Cache hits never trigger a poll. Keep startup sync on for catch-up after longer outages. See [rate limiting](../README.md#rate-limiting).

All configured tokens verified against the same bank account share arrivals. An unverified token must first confirm the account through a normal read or sync. When the new token confirms a movement previously cached by another token, it qualifies only if the rule was active when the cache first saw it.

The local cache is the baseline. A rule considers newly cached movements dated on or after its creation day in Prague. This excludes older backfills, including late postings dated before that day. Uncached payments from earlier on the same day can qualify. For a sweep, wait for a normal sync to bring the cache up to date before enabling the rule. Paused rules skip arrivals.

### Admin and recovery

Open **Subscriptions** at `/admin/subscriptions` on the OAuth HTTP server. Filter by account, destination or state. Review the rule, pause or resume it, send a synthetic test, or delete it. Each rule's event history shows the original JSON, destination identifier, queue and update times, HTTP statuses or safe failure labels, attempts and next retry. Synthetic tests bypass history. The MCP list tool reports `targetAvailable`, `pending` and `dead`.

The worker dispatches client destinations concurrently with a bounded number of sends. The sender times out after 10 seconds. A failed send ends that client endpoint’s batch so its remaining events wait for the next round. A slow receiver can still delay the next round. Failed POSTs retry after 30 seconds, doubling the delay. Missing targets and unavailable accounts hold delivery without consuming attempts. After eight failures an event becomes dead. Check the receiver before requesting redelivery. An enabled rule can requeue a dead or delivered event to its original target name. This preserves the payload, delivery ID and attempt history and starts a fresh retry budget. A receiver that already processed the key should acknowledge it without repeating the action.

Protect SQLite and backups as bank data. Filters are stored as JSON. Event bodies and attempts remain until subscription deletion, independently of cache purges. With `FIO_CACHE_ENCRYPT=true`, newly queued bodies are encrypted using the cache key. Changing this setting does not convert historical webhook bodies. Keep the original key available.
