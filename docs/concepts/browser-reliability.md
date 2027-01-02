# Browser state, failure handling, and observability

[Back to concepts](../README.md)

## React orchestrates external state

[App.tsx](../../frontend/src/App.tsx) coordinates the inbox, recent sends and bulk acceptance. `PaymentList` and Accept All share a busy state, so a row operation and bulk action cannot overlap. `PaymentForm` locks synchronously before awaiting a wallet call.

[useInbox.ts](../../frontend/src/utils/useInbox.ts) merges unlisted live notices with the latest queue read. Late or timed-out reads cannot replace a newer success. A failed read preserves current rows and offers **Try again**. A failed listener has a separate warning even if listing succeeded. After wallet connection, the app reads on reconnect, return to the foreground and once a minute while visible. If wallet access fails or is interrupted, **Connect wallet** lets the user retry explicitly. With local storage available, reopening the page also waits for this action.

A newer proof for a pending payment can replace its earlier notice. The SDK still checks the reviewed notice against its original authenticated source before crediting it. Only an affirmative wallet credit creates a completion marker. In that browser, subsequent updates to transaction proofs leave the payment closed. A different payment with a reused delivery ID remains available.

New local markers are scoped to the network and receiving identity. They hash the sender and the original transaction ID and output index. Older markers only match an exact envelope on the original relay. The browser retains up to 256 recent markers per scope. Clearing or denying storage, changing devices, or receiving a proof update for an older marker limits this protection. The cache cannot establish settlement or coordinate concurrent actions across devices.

## Partial failure is normal in a multi-service operation

Accept All processes the current list sequentially. Successful rows are removed as they complete; failed rows remain; the summary counts both. Sequential processing limits concurrent wallet prompts and avoids discarding successes because a later item failed. It is not an all-or-nothing batch.

The app requires a positive wallet receipt before it removes a row or funds a return. It records the credit immediately. A return that loses its response leaves a warning to check wallet history before sending again.

PeerPay saves an opaque attempt marker before sending, accepting or returning. If site storage is unavailable, these actions stop before a wallet request. Send and return warnings apply across profiles in the same browser and origin. An interrupted credit is tracked by output, network and receiving identity. None of these markers stores the raw identity or amount. Clearing site data or leaving private browsing can erase them. They cannot coordinate simultaneous actions across devices.

An incoming amount marked **To review** is an offer. If a response was lost, compare **Transaction details** with the transaction ID and amount in the original wallet. **I don’t see it in my wallet** only reveals the next step. Use **Accept this payment** only if you are sure it is missing. **Check wallet** on a saved receipt verifies the original credit before clearing the notice. It cannot add funds or make a return.

A successful send records submission only. Compare the recipient amount, any platform fee and the total before wallet fees with the session history. Use wallet history to verify the final debit and ask the recipient to confirm acceptance.

## Error boundaries and secondary effects

[ErrorBoundary.tsx](../../frontend/src/components/ErrorBoundary.tsx) renders a reload screen for React rendering failures and reports the component error. Global error and unhandled-rejection handlers supplement it. Async event-handler failures still need their own `try/catch` paths; an error boundary is not a substitute.

[sfx.ts](../../frontend/src/utils/sfx.ts) synthesizes quiet Web Audio cues, unlocks audio after interaction, and keeps playback failures out of payment success/failure handling. [QRScanner.tsx](../../frontend/src/components/QRScanner.tsx) handles camera permission, secure-context checks, rear-camera preference/fallback, startup timeouts, and stream cleanup. Test those paths on the actual browser/WebView used for a demo.

## What telemetry records

[telemetry.ts](../../frontend/src/utils/telemetry.ts) sends operational events to `https://usercom.babbage.systems/signals` with source `peerpay`. Events cover lifecycle/errors, inbox and payment outcomes, contacts, and QR activity. Release version comes from `frontend/package.json`.

| Field/policy | Current behavior |
| --- | --- |
| Browser identifiers | Generated persistent anonymous ID plus per-page session ID; these enable correlation and are not a promise of anonymity. |
| Page location | Origin and pathname; query and fragment are omitted from the event URL. |
| Context | Bounded depth/field/array sizes; sensitive key names are redacted. |
| Text | Redacts common long encoded/hex values, email patterns, query values, and local usernames. |
| Amounts | Payment events use ranges such as `100-999`, not exact values. |
| Queue | Up to 80 events in localStorage when available; batches of up to 20. |
| Delivery | Scheduled flush, 4-second request timeout, retries, and page-hide/visibility beacon attempts. |
| Error deduplication | Suppresses repeated matching error reports within 30 seconds. |

Telemetry is best effort. A queued/beacon event is not evidence that the server stored it. The error screen's statement that a report “was sent” should not be treated as delivery confirmation. The implementation has both a retry timer and normal follow-up flush scheduling; do not assume every retry waits the full configured 15 seconds.

## Privacy boundaries for builders

Keep event names and tags fixed and non-sensitive. Context sanitization does not make arbitrary custom event names, tags, or pathnames safe for personal data. Exact payment payloads, identity keys, certificates, and wallet responses should never be included in new telemetry calls.

Sanitization is heuristic, not a proof that every possible secret is removed. Browser console logging is separate from the telemetry sanitizer, and several failure paths log error objects. Review and redact logs before sharing them.

There is no runtime telemetry opt-out setting in this app. Local development initializes the same reporting path. A fork should deliberately review the endpoint, data policy, and any consent/disable controls before shipping. Offline unit tests are available without opening the live app.

## Transferable design lessons

Keep financially meaningful operations behind a small adapter with explicit result checks. Represent failed and completed steps independently. Treat messaging, wallet state, display state, and observability as different systems with different guarantees. Extend the [existing test suite](../../frontend/src/utils/paymentCompatibility.test.ts) at these boundaries, and use a real two-wallet session to qualify integration behavior.
