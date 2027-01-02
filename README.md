# PeerPay

**Learn to build identity-addressed Bitcoin SV payments with a browser app and a BRC-100 wallet.**

PeerPay is a working React application for sending, receiving, accepting, and returning BSV payments. It demonstrates how to compose a wallet interface, identity discovery, encrypted Message Box delivery, and transaction proofs without running an application-specific backend. Babbage operates the [hosted app](https://peerpay.metanet.app/); compatible wallet implementations provide the wallet interface.

This repository contains an application, not a published React component package. Clone it to run or study it. The payment client is `PeerPayClient` from **`@bsv/message-box-client`**. Both package manifests in this repository are private.

## Start here

| Your goal | Start with |
| --- | --- |
| Run the application locally | [Quick start](#quick-start) |
| Demonstrate a complete payment | [Two-wallet demo](docs/demo.md) |
| Understand who does what | [Architecture and source map](docs/architecture.md) |
| Learn identity, trust, and contacts | [Identity and contacts](docs/concepts/identity-and-contacts.md) |
| Understand the other protocols | [Concept guide and glossary](docs/README.md) |
| Reuse the patterns in another app | [Builder lab](docs/builder-lab.md) |
| Diagnose a failed demo | [Troubleshooting](docs/troubleshooting.md) |
| Build, host, or contribute | [Development and deployment](docs/development.md), [contributing](CONTRIBUTING.md) |

## What you can learn

- **Wallet delegation:** request transactions and cryptography through BRC-100 while the wallet controls keys, permissions, funding, and transaction processing.
- **Identity and trust:** distinguish an identity key, a certified attribute, and a local contact name; resolve a recipient without making a payment address the user interface.
- **Identity-addressed payments:** select a recipient by identity, contact, or QR, then let BRC-29 remittance derive the payment output.
- **Asynchronous delivery:** combine an initial inbox fetch with live messages, and distinguish delivery from wallet acceptance.
- **Portable transactions:** validate byte representations and normalize legacy BEEF into AtomicBEEF at a compatibility boundary.
- **Wallet-backed application data:** save encrypted contacts using wallet outputs and baskets instead of a PeerPay user database.
- **Resilient UI:** preserve failed inbox rows, process bulk acceptance sequentially, use integer satoshis, and report bounded operational telemetry.

PeerPay does not implement a wallet, Message Box server, certificate issuer, or overlay service. It consumes those capabilities. “Submitted this session” shows up to five sends in memory, including the platform fee where applicable. Check wallet history for the final debit and ask the recipient to confirm acceptance. There is no invoice, request-payment, fiat-conversion, or confirmation-tracking UI.

## Quick start

Use **Node.js 22.23.4** and npm to match CI. For payment operations you also need an unlocked, funded BRC-100 wallet reachable by `WalletClient` from the browser or wallet-hosted WebView. Two separate wallet identities make the demo meaningful.

```sh
git clone https://github.com/p2ppsr/peerpay.git
cd peerpay/frontend
npm ci
npm run dev
```

Open **http://localhost:5173** in your wallet-compatible browser environment. The dev server uses that exact port and fails if it is occupied. For example, Metanet Desktop/Mobile can host the app with a wallet bridge; a browser without a reachable wallet can render the UI but cannot complete the payment workflow. Follow your wallet's setup and permission prompts.

The frontend needs no `.env` file or private key in source. **Localhost is not a sandbox:** [constants.ts](frontend/src/utils/constants.ts) selects `https://messagebox.babbage.systems` for both local and production use, and the checked-in LARS/CARS configurations use mainnet. A hostname beginning with `staging.` or `staging-` selects the [Terra test network and its staging relay](docs/concepts/messaging-and-overlays.md). Opening the app initializes wallet/inbox activity and telemetry. Use dedicated demo wallets, a small agreed payment amount, and funds for any wallet/service fees. See [demo preparation](docs/demo.md#prepare-the-demo).

From `frontend/`, validate your checkout:

```sh
npm test
npx tsc --noEmit
npm run build
npx vite preview --host 127.0.0.1
```

The build is written to `frontend/build/`. Preview serves the built app, normally at http://127.0.0.1:4173. Origin changes can cause new wallet permission prompts. `npm run build` does not run TypeScript checking; run the separate command above.

The root package is for **LARS/CARS orchestration**. Root `npm start` starts LARS, and root `npm run build` invokes CARS. Neither is the frontend quick-start command. You do not need root dependencies, Docker, or deployment credentials to use Vite or the offline unit tests.

## How a payment moves

```mermaid
sequenceDiagram
    participant A as Sender's PeerPay
    participant W as Sender's BRC-100 wallet
    participant M as Message Box service(s)
    participant B as Recipient's PeerPay
    participant R as Recipient's BRC-100 wallet
    A->>W: Derive payment key and create action
    W-->>A: Transaction and remittance data
    A->>M: Authenticated, encrypted payment message
    M-->>B: Live delivery or inbox retrieval
    B->>B: Normalize transaction bytes and BEEF
    B->>R: Internalize payment output
    R-->>B: Wallet result
    B->>M: Acknowledge message
    B->>B: Remove successful inbox row
```

The client libraries perform most arrows; the React components orchestrate the user journey. “Payment sent” means the send call completed. It does not prove that the recipient accepted the output or that the transaction has a block confirmation. See [wallets and payments](docs/concepts/wallets-and-payments.md) and [messaging and overlays](docs/concepts/messaging-and-overlays.md).

### A short demo

1. Open PeerPay with two different wallet identities, Alice and Bob.
2. On Alice's side, select Bob through identity search, a saved contact, or **Scan QR**. Compare Bob's full identity key through a trusted channel.
3. Enter a positive whole number of satoshis and choose **Send Payment**. Approve the wallet operation.
4. On Bob's side, observe the incoming row and choose **Accept**. Confirm the wallet records the received output and the row is removed.
5. Reload both apps: wallet-backed data survives; Alice's in-memory recent-send list does not.

Use the [full demo script](docs/demo.md) for expected results, delayed delivery, contact/QR demonstrations, and how to handle ambiguous failures. **Check the total before sending.** On the [two official HTTPS origins](frontend/src/utils/paymentCosts.ts), ordinary sends include a 103,301-sat Metanet platform fee through [Babbage Go](https://github.com/p2ppsr/babbage-go). Localhost and self-hosted copies use the wallet directly with no platform fee. Returns carry no platform fee anywhere. Wallet fees may still apply.

**Return** is disabled below 2,000 sats. For larger amounts, confirm the net cost before the wallet accepts and sends back `amount - 1,000`. This policy and its failure boundaries are explained [here](docs/concepts/wallets-and-payments.md#reject-is-a-policy-not-an-undo).

## The concepts, with code to inspect

| Concept | Explanation | Application entry point |
| --- | --- | --- |
| BRC-100, wallet permissions, BabbageGo | [Wallets and payments](docs/concepts/wallets-and-payments.md) | [peerPayClient.ts](frontend/src/utils/peerPayClient.ts) |
| BRC-29, BRC-42/43, UTXOs, integer satoshis | [Wallets and payments](docs/concepts/wallets-and-payments.md) | [PaymentForm.tsx](frontend/src/components/PaymentForm.tsx) |
| Message Box, authentication, encryption, live delivery, overlays | [Messaging and overlays](docs/concepts/messaging-and-overlays.md) | [App.tsx](frontend/src/App.tsx) |
| Certificates, discovery, contacts, baskets, PushDrop, UHRP, QR | [Identity and contacts](docs/concepts/identity-and-contacts.md) | [ContactModal.tsx](frontend/src/components/ContactModal.tsx) |
| BEEF, AtomicBEEF, SPV, byte serialization | [Transactions and bytes](docs/concepts/transactions-and-bytes.md) | [paymentTransaction.ts](frontend/src/utils/paymentTransaction.ts) |
| React state, deduplication, partial failures, telemetry | [Browser reliability](docs/concepts/browser-reliability.md) | [paymentCompatibility.ts](frontend/src/utils/paymentCompatibility.ts), [telemetry.ts](frontend/src/utils/telemetry.ts) |
| Vite, TypeScript, npm lockfiles, LARS and CARS | [Development and deployment](docs/development.md) | [deployment-info.json](deployment-info.json) |

## Repository layout

```text
README.md                  Builder entry point
docs/                      Explanations, demos, exercises, troubleshooting
frontend/
  src/App.tsx              Bulk acceptance, status, recent sends
  src/utils/useInbox.ts    Queue refresh, live delivery and receipt handling
  src/components/          Payment, identity/contact, QR, and amount UI
  src/utils/               Client composition, compatibility, telemetry, audio
  package-lock.json        Reproducible frontend dependencies
  vite.config.mjs          Dev server and build output
deployment-info.json       Frontend-only LARS/CARS configuration
.github/workflows/         Production CARS release automation
package-lock.json          Separate orchestration dependency lockfile
```

The frontend `0.1.59` lockfile resolves SDK `4.6.0`, Message Box client `2.11.0`, Identity React `4.0.0`, UHRP React `2.0.0`, Babbage Go `0.1.21` and Satoshi Shop client `2.0.8`. Read the [version and dependency notes](docs/development.md#dependencies-and-validation) before upgrading.

### Payment profile affinity and receipt cleanup

Consequential sends, accepts and returns now require the optional provider-negotiated
`WalletClient.bindSession` extension. The original relay client and authenticated
envelope bindings are retained, while wallet actions and relay authentication use
the same scoped profile. Ordinary identity and inbox reads remain available to
legacy wallets. An unsupported provider gives a reconnect-and-review instruction
before a payment is requested. Never retry a scoped failure through an unbound
wallet, and retain original-payment review after any action may have taken effect.

If the session expires while a successful credit or acknowledgement is returning,
PeerPay binds the same reviewed profile once to verify and finish acknowledgement.
It never repeats the wallet import or creates a return during that refresh. A
different profile cannot use the original payment's refresh.

SDK `4.6.0` supplies the optional session extension. Supporting wallet providers
must enforce it through their concrete profile wallet and permission layer.
Message Box client `2.11.0` keeps the original authenticated notice and conditionally
acknowledges its delivery revision. Clearing a recovered notice independently checks
the wallet credit first. Checking that receipt never imports it again or starts a return.

Before deployment, upgrade every configured relay replica and apply its delivery
revision migration. Qualify stale-revision refusal, replacement retention, legacy
clients and rollback. Never fall back to deleting by ID after a conditional refusal.
This frontend's merge deploys the app, so complete that relay qualification first.

Automatic receipt cleanup refuses self-payments or merged outgoing history when
the wallet cannot independently prove the received output's ownership. The notice
and funds stay intact. Check the original wallet history before any further action.

## Reuse and contribution

Start with the [builder lab](docs/builder-lab.md): run offline transaction-format exercises, trace one payment, then adapt a small integration with explicit wallet and Message Box dependencies. Components in this app import a shared client; they are not independently packaged widgets. The [architecture guide](docs/architecture.md) documents their real props and coupling.

For changes, see [CONTRIBUTING.md](CONTRIBUTING.md). Include the browser/wallet environment, relevant package versions, and whether a report concerns discovery, delivery, internalization, or acknowledgement. Never include private keys, seed words, payment payloads, or unredacted wallet logs in issues.

### License status

The previous frontend README named the Open BSV License, but this checkout contains no repository license file and neither private package manifest declares a license. Ask the maintainers to provide the authoritative terms before redistributing or incorporating the code. Dependencies have their own licenses. This documentation does not add or infer a license grant.
