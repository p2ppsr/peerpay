# Message Box delivery, authentication, and overlays

[Back to concepts](../README.md)

## Why a payment app needs messaging

Creating an output is only part of this payment flow. The recipient also needs the transaction and derivation instructions to recognize and internalize it. PeerPay packages those into a payment token and delivers it to the recipient's `payment_inbox` through Message Box.

The queue lets sender and recipient act at different times. WebSocket delivery makes an open inbox responsive; an HTTP inbox fetch recovers pending messages when the application opens. A live connection is a transport convenience, not the source of financial truth.

In the locked client, `sendLivePayment` creates a payment token once, attempts live messaging, and falls back to HTTP if that attempt fails. That internal fallback reuses the token. Clicking Send again in the UI starts a new application send and can create a different payment. Do not confuse delivery retry with creating another transaction.

## Authentication and encryption solve different problems

Authentication establishes the key-based participant involved in a request or connection. Message-body encryption limits who can read the payment envelope. The Message Box client uses wallet cryptographic capabilities and authenticated HTTP/WebSocket facilities. Its default message body encryption uses wallet `encrypt`/`decrypt` under protocol `[1, 'messagebox']` with the counterparty identity and a per-message key ID.

The UI passes no `skipEncryption` option for payments. Keep this behavior when adapting the pattern. Encryption does not hide all routing metadata: services still need information such as destination, timing, and queue identity to deliver messages. HTTPS protects the network transport; end-to-end body encryption addresses a different trust boundary.

For the underlying standards see [BRC-103 peer authentication](https://github.com/bsv-blockchain/BRCs/blob/master/peer-to-peer/0103.md), [BRC-104 HTTP transport](https://github.com/bsv-blockchain/BRCs/blob/master/peer-to-peer/0104.md), and the [Message Box implementation](https://github.com/bsv-blockchain/ts-stack/tree/main/packages/messaging/message-box-client). PeerPay delegates these protocols rather than implementing a bespoke password/session backend.

## Where does the recipient receive messages?

An identity is a key, not a server URL. Message Box host advertisements connect an identity with a host. Overlay lookup can resolve those records; the client has a configured default host when no suitable advertisement is found.

An **overlay topic manager** defines which transaction outputs belong to a topic. A **lookup service** answers application queries over admitted outputs. The Message Box library uses these facilities for host advertisements, including `tm_messagebox` records and `ls_messagebox` lookup. SHIP is used by the underlying stack to discover services and distribute relevant transactions. These are application indexes over blockchain-linked records, not another consensus network.

The [Message Box overlay services](https://github.com/bsv-blockchain/messagebox-services) repository explains identity-to-host advertisements. PeerPay's own [deployment manifest](../../deployment-info.json) defines no topic managers or lookup services; its libraries consume external ones.

## What PeerPay configures explicitly

[constants.ts](../../frontend/src/utils/constants.ts) selects the Message Box route from the hostname. Localhost, production and ordinary starter domains use `https://messagebox.babbage.systems` with the mainnet preset. On these hosts the client resolves the recipient’s advertised route for payments and returns.

A hostname starting with `staging.` or `staging-` selects the Terra test network. On this route the client uses the `teratestnet` preset and pins inbox reads, live delivery, sends and returns to `https://staging-messagebox.babbage.systems`. Use two Terra test wallets with the same relay. A URL query or path cannot switch modes. This setting covers payment messaging. Contacts, identity and telemetry have their own service configuration.

[The app](../../frontend/src/utils/peerPayClient.ts) checks the wallet network before connecting and again before a payment, return or credit. Since both test chains report `testnet`, staging checks the wallet’s header at Terra block 44,000 against a known hash. Switch wallets if the network differs. If the header is unavailable, reconnect after the wallet can provide it. No payment is attempted when this check fails.

At startup [useInbox.ts](../../frontend/src/utils/useInbox.ts) obtains the wallet identity, then starts the live connection and inbox read independently. It leaves host advertisement to the wallet or service operator. It does not call `anointHost`.

For a first demo, use the same configured service on both sides. In a multi-host extension, establish and validate the recipient's host advertisement, incoming host choice, queue permissions, and acknowledgement behavior. Changing a URL constant alone is not a complete service migration or network switch.

## Delivery semantics in the React application

The app reads all authenticated pages with `listIncomingPaymentsPage`, following the raw cursor across skipped rows. The SDK disables paid responses and skips envelopes that include extra payments. A warning distinguishes unreadable notices from an empty inbox.

The app keeps one visible row per message ID and suppresses duplicate transaction outputs under different delivery IDs. It retains live arrivals through delayed or failed reads until the queue lists them. A read also checks recently completed transaction fingerprints before showing a notice. This helps when wallet credit succeeded but acknowledgement was interrupted.

Acceptance internalizes first, then acknowledges the message. Acknowledgement advances queue state; it neither reverses a transaction nor proves a block confirmation. Reconnection, concurrent initial fetches, multiple tabs, and partial failures need explicit reconciliation in a larger product. See [browser reliability](browser-reliability.md) for the current app's limits and [wallets and payments](wallets-and-payments.md) for financial state transitions.
