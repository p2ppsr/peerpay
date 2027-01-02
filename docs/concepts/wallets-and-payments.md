# Wallets, identity-addressed outputs, and payment state

[Back to concepts](../README.md)

## BRC-100: ask the wallet to do the sensitive work

A wallet is a capability provider. The application requests actions; the wallet mediates permission and holds the keys. `WalletClient` exposes the interface to the browser application. The concrete transport and approval UI depend on the installed wallet/host environment.

The [shared client](../../frontend/src/utils/peerPayClient.ts) uses the wallet directly for the inbox, acceptance, returns and all starter sends. Its [portable-result adapter](../../frontend/src/utils/walletCompatibility.ts) normalizes results from `createAction`. To review the amount without requesting a payment, use the same helper as the form.

```ts
import { platformCharge, subtotal } from './paymentCosts'

const amount = 5000
const review = { amount, platformCharge, totalBeforeWalletFees: subtotal(amount) }
```

The form calls the app’s `sendPayment` helper only after the user chooses Send. It uses the client’s `sendLivePayment` for delivery. On official origins the app loads a [send-only Go wrapper](../../frontend/src/utils/hostedSender.ts) and reuses the existing authenticated connection. If the module fails to load, no wallet request is made. Keep the shared wallet plain so a return cannot pick up the send fee.

Through its libraries, the app relies on wallet public-key derivation, encryption/decryption, authentication, transaction creation, internalization, and contact storage operations. [BRC-100](https://github.com/bsv-blockchain/BRCs/blob/master/wallet/0100.md) specifies the interface. A wallet permission refusal should be handled as a failed operation, not worked around by embedding a private key in frontend code.

## An identity key is not the payment output key

The recipient's identity key is a compressed secp256k1 public key, commonly represented as 66 hexadecimal characters beginning with `02` or `03`. It identifies the counterparty. A BRC-29 payment derives an output key for that payment rather than repeatedly paying directly to the same identity key.

[BRC-42](https://github.com/bsv-blockchain/BRCs/blob/master/key-derivation/0042.md) defines counterparty key derivation. [BRC-43](https://github.com/bsv-blockchain/BRCs/blob/master/key-derivation/0043.md) scopes use with a protocol ID, key ID, and counterparty. These are contexts that both wallets must agree on, not arbitrary labels to rename in one app.

The locked Message Box client delegates to the SDK's `Brc29RemittanceModule`, with payment protocol ID `[2, '3241645161d8']`. It produces a P2PKH output and remittance metadata containing a derivation prefix and suffix. The recipient uses the sender identity and those instructions to derive the corresponding spending key through its wallet. The frontend does not receive that private key.

The transferable pattern is **stable identity for addressing, purpose-scoped derived keys for operations**. Reuse the remittance implementation instead of recreating cryptographic derivation in a React component. [BRC-29](https://github.com/bsv-blockchain/BRCs/blob/master/payments/0029.md) is the payment reference.

## Outputs and exact amounts

A transaction consumes earlier outputs and creates new outputs. An outpoint identifies one output by transaction ID and output index. The wallet handles inputs, fees, change, signing, and its broadcast policy; the app requests an amount to a counterparty.

PeerPay accepts positive safe-integer **satoshis**, not decimal BSV or fiat. [SatoshiInput.tsx](../../frontend/src/components/SatoshiInput.tsx) accepts digits only and checks `Number.isSafeInteger`. `PaymentForm` validates again before sending. Display uses locale grouping and rejects fractional, negative, or unsafe numbers. There is no exchange-rate dependency. For example, enter `100`, not `0.000001` or `1e2`.

Only ordinary sends on `https://peerpay.metanet.app` and `https://frontend.f1dc9a42ebab03915c809881f75d7e09.projects.babbage.systems` include the 103,301-sat Metanet platform fee. The [policy](../../frontend/src/utils/paymentCosts.ts) uses the browser’s exact HTTPS origin. Using the same Message Box host has no effect.

For a 5,000-sat send, the official app requests 108,301 sats before wallet fees. A local or independently hosted starter requests 5,000 sats before wallet fees. In both cases the recipient gets 5,000 sats. [ActualFee.test.ts](../../frontend/src/utils/ActualFee.test.ts) checks unsigned wallet outputs for both official sites, local builds, alternate ports and lookalike domains, and verifies that returns never include the platform payment.

Safe-integer validation prevents JavaScript precision loss; it does not establish available balance, fee sufficiency, or wallet policy approval.

## Creation, delivery, acceptance, acknowledgement

| Milestone | Actual path | What you know |
| --- | --- | --- |
| Create | `sendLivePayment` → remittance module → wallet action | The client obtained the payment transaction/artifact. |
| Send | Client delivers its envelope through messaging | The send operation resolved; recipient processing is separate. |
| Receive | List/live callback supplies an incoming envelope | A payment candidate is available to inspect and accept. |
| Normalize | `prepareIncomingPayment` → `normalizePaymentTransaction` | Bytes parse as supported transaction packaging. |
| Accept | Client remittance module calls wallet internalization | Wallet processing returned; validation belongs to the wallet/SDK. |
| Acknowledge | Client removes the message after internalization | Queue lifecycle advanced. This is not a block confirmation. |
| Update UI | Compatibility helper returns; React removes the row | This application observed completion of the helper call. |

An incoming envelope includes `messageId`, `sender`, and `token`. The token carries `transaction`, `amount`, `customInstructions.derivationPrefix`, `customInstructions.derivationSuffix`, and optionally `outputIndex`. `messageId` identifies delivery; an outpoint identifies a transaction output. Do not use one as a substitute for the other.

PeerPay’s [acceptance wrapper](../../frontend/src/utils/paymentCompatibility.ts) requires `paymentResult.accepted === true`. It passes the SDK’s original payment object back for review. The [message adapter](../../frontend/src/utils/CompatiblePeerPayClient.ts) normalizes supported legacy BEEF at the decrypted notice boundary so listing and a fresh read agree.

If the wallet explicitly refuses the first unsigned payment proposal, PeerPay reports that the payment was not approved. Refusing a return keeps the original credit. If the wallet disconnects, times out or fails during signing, check the original wallet before trying again.

Wallet credit and relay acknowledgement are separate. A recent completion marker can hide a repeated notification in the same browser. If a send loses its response, check the original wallet and recipient before considering a new payment.

<a id="reject-is-a-policy-not-an-undo"></a>

## What a return costs

The current [reject wrapper](../../frontend/src/utils/paymentCompatibility.ts) first normalizes the transaction and validates a positive safe-integer amount.

| Incoming amount | Current behavior |
| --- | --- |
| 1–1,999 sats | Return is disabled. The notice remains available to accept. |
| 2,000 sats or more | Review the deduction, confirm, then accept and send `amount - 1,000` sats to the sender. |

The 1,000-sat deduction and 1,000-sat minimum refund are current library/application policy, not a blockchain rule or a promise about actual miner fees. At 2,000 sats the refund request is 1,000 sats. The returned payment is a new message that the original sender may need to accept.

A return of a 5,000-sat payment sends 4,000 sats back. The wallet credits 5,000 sats and returns 4,000, leaving 1,000 sats before wallet fees. Cancel the review to leave the notice untouched.

PeerPay tracks incoming rows by sender and transaction output. If a different payment replaces one under review, the dialog closes. Check the updated inbox and choose the payment again. A refreshed proof for the same output and amount keeps the review open.

PeerPay rechecks the connected profile and network before asking the wallet to send, accept or return funds. If you switch profiles after accepting a payment, PeerPay stops before requesting the return. Reload with the intended profile and check its history.

The app records the credit before sending a return. If confirmation is lost, check wallet history and the original sender’s inbox before taking further action. A disappearing row alone cannot prove a return was received.

For a basic demo, use **Accept**. If demonstrating a return, explain the policy first, record both wallets' outcomes, and never describe it as canceling or reversing a confirmed transaction.
