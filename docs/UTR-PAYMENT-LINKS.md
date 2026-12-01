# UTR Payment Links (manual UPI + UTR verification)

Payment links for merchants (e.g. the Bhisi app) whose customers pay **manually** to the merchant's UPI ID
and then submit the 12-digit **UTR**. The gateway verifies the UTR **only** against bank credit-alert emails
in the merchant's connected Gmail inbox that come from a **stored allowlist of trusted sender addresses**.

This flow is separate from the queue / timer / amount-only checkout (`/checkout/:id`). A link is a
`payment_sessions` row with `method = 'UPI_UTR'`, so it never enters the single-slot queue, the 5-minute
timer or the amount-only attribution engine.

## Customer page — `GET /paylink/:id` (checkout portal, e.g. https://pg.infravan.tech/paylink/<id>)

| Amount | Page |
| --- | --- |
| ≤ ₹2000 (`UTR_QR_MAX_AMOUNT`) | UPI QR (with amount) + "Pay with UPI app on this phone" + UPI ID |
| > ₹2000 | **No QR.** Amount in bold, UPI ID, **Copy & Pay** (copies the UPI ID, then opens `upi://pay?pa=…&pn=…&cu=INR`, which Android turns into the UPI app chooser) |

Always shown, bold red: **"Copy UTR after Payment to Scan your Payment"**.
When the customer comes back (page becomes visible again, or after 20 s for scan-from-another-phone),
**"Paid ? Submit UTR"** appears → UTR input + **Paste** + **Submit** (exactly 12 digits) → **Processing**
(polls every 3 s) → **Success**, or **Partial** ("Your payment is received but it's partial", paid amount
with a green tick, Remaining amount, **Pay Remaining Amount** → new link for the balance), or a
"couldn't verify yet / UTR already used" screen with "Submit UTR again".

### Flutter WebView wrapper
`upi://` (and `intent://`) URLs must be handed to Android, not loaded in the WebView:

```dart
NavigationDelegate(
  onNavigationRequest: (req) async {
    final uri = Uri.parse(req.url);
    if (uri.scheme != 'http' && uri.scheme != 'https') {
      await launchUrl(uri, mode: LaunchMode.externalApplication); // shows the UPI app chooser
      return NavigationDecision.prevent;
    }
    return NavigationDecision.navigate;
  },
)
```
Clipboard: `navigator.clipboard` works in Android WebView on https; the page falls back to
`document.execCommand('copy')` and, for Paste, asks the user to long-press if reading the clipboard is blocked.

## Verification rules (packages/core/src/utr-verification.js)

A claim is verified only when an email returned by the Gmail API for the merchant inbox:
1. has a From address **exactly** in `trusted_email_senders` for the merchant (Merchant Admin → *UTR Links & Trusted Bank Emails*),
2. passes Gmail's own sender authentication — the **topmost** `Authentication-Results: mx.google.com` header shows DMARC pass or DKIM pass aligned with the From domain (`UTR_REQUIRE_EMAIL_AUTH=true`, default),
3. contains the UTR as a standalone 12-digit token,
4. is a credit alert with a parseable credited amount,
5. arrived after the (root) link was created (30 min clock slack).

Amount received ≥ link amount → `SUCCESS`; less → `PARTIAL` (remaining = link − received).
**One-time UTR:** a partial unique index on `utr_claims(utr) WHERE status IN ('PENDING','VERIFIED')` plus a
check against completed legacy sessions — a UTR can pay only once, gateway-wide.

The lookup goes payment-api → gmail-observer `POST /api/internal/utr-lookup` (internal token derived from
`JWT_SECRET`) → Gmail API. It never uses the public observation-ingest endpoint, so posted/injected
"observations" or forwarded fake emails cannot verify a claim. Unverified claims are retried every
`UTR_VERIFY_INTERVAL_MS` until `UTR_VERIFY_WINDOW_MS`, then marked `NOT_FOUND` (customer may resubmit).

## Merchant API

`POST /api/v1/paylinks` — signed with the merchant **webhook secret**:
```
X-Merchant-Id: <merchant id>
X-Timestamp:   <unix ms>          (±5 min)
X-Signature:   sha256=<hex HMAC_SHA256(secret, `${timestamp}.${rawBody}`)>
{ "orderId": "BH-<intentId>", "amount": "3000.00", "metadata": { "intentId": "...", "dueId": "...", "memberId": "..." },
  "returnUrl": "https://app.example/pay/<dueId>?from=gateway", "customer": { "name": "..." }, "description": "..." }
→ 201 { linkId, orderId, amount, amountPaise, status: "AWAITING_UTR", paymentUrl }
```
Idempotent per `orderId` (same amount returns the existing link, 200).

Public: `GET /api/v1/paylinks/:id`, `POST /api/v1/paylinks/:id/utr {utr}`, `POST /api/v1/paylinks/:id/remaining`.
Admin (merchant-admin session): `GET|POST /api/v1/admin/trusted-senders`, `DELETE /api/v1/admin/trusted-senders/:id`, `GET /api/v1/admin/utr-claims`.

## Webhook (gateway → merchant)

Standard signature (`X-Gateway-Signature: sha256=HMAC(secret, rawBody)`), events `SUCCESS` and `PARTIAL`:
```json
{ "event": "PARTIAL", "paymentId": "<linkId>", "linkId": "<linkId>", "orderId": "BH-…", "paymentLink": true,
  "utr": "512345678901", "partial": true,
  "amount": "1000.00", "amountPaise": 100000,            // amount RECEIVED in this payment
  "expectedAmountPaise": 300000, "remainingPaise": 200000, "overpaidPaise": 0,
  "parentLinkId": null, "rootOrderId": "BH-…", "completedAt": "…",
  "verification": { "source": "GMAIL", "sender": "alerts@hdfcbank.net" },
  "metadata": { "intentId": "…", "dueId": "…", "memberId": "…" } }
```
Failed deliveries of payment-link webhooks are retried (5 s, 30 s, 2 m, 10 m, 1 h; `WEBHOOK_MAX_RETRIES`).

## Environment (all optional)

| Var | Default | Meaning |
| --- | --- | --- |
| `UTR_QR_MAX_AMOUNT` | `2000` | QR shown up to this rupee amount |
| `UTR_REQUIRE_EMAIL_AUTH` | `true` | require DKIM/DMARC pass on the trusted sender's mail |
| `UTR_VERIFY_WINDOW_MS` | `900000` | how long a submitted UTR is re-checked |
| `UTR_VERIFY_INTERVAL_MS` | `8000` | re-check interval |
| `UTR_EMAIL_LOOKBACK_DAYS` | `3` | Gmail search window |
| `UTR_TRUSTED_SENDERS` | – | one-time seed of the allowlist when empty (comma separated) |
| `PAYLINK_TTL_HOURS` | `72` | link validity before UTR submit |
| `PUBLIC_CHECKOUT_URL` | – | base for returned `paymentUrl` (else derived from host) |
| `GMAIL_OBSERVER_INTERNAL_URL` | `http://127.0.0.1:6003` | where payment-api reaches gmail-observer |
| `INTERNAL_SERVICE_TOKEN` | derived from `JWT_SECRET` | payment-api ↔ gmail-observer token |
| `CHECKOUT_PROXY_ALLOW_ADMIN` | `false` | the public checkout domain no longer proxies `/api/v1/admin/*` |
