# Development, configuration, and deployment

[Back to the builder guide](README.md)

## Frontend development

Use Node 22.23.4. From the repository root:

```sh
cd frontend
npm ci
npm run dev
```

Vite uses port 5173 with `strictPort: true`. The checked-in server configuration binds broadly (`host: true`) and allows all hosts. Use it on a trusted development network; a local-only session can run `npm run dev -- --host 127.0.0.1`. Do not expose the Vite development server as production hosting.

For camera scanning, use HTTPS or loopback localhost with browser camera permission. Opening a phone on a plain HTTP LAN address is not the same secure context as localhost on that phone. The wallet bridge must also work in the chosen browser/WebView and origin.

## Dependencies and validation

There are two independent npm projects, not an npm workspace. `frontend/package-lock.json` controls the app; the root lockfile controls deployment tooling. `npm ci` installs exactly the appropriate lockfile instead of resolving a new dependency set.

The root SDK `^2.5.0` and Toolbox client `2.12.0` overrides apply to the historical
CARS/LARS CLI dependency tree. They do not select the SDK bundled into the wallet
application. The workflow verifies from `frontend/`, then explicitly runs
`npm ci --prefix frontend` before the CARS build and rejects changes to the app's
manifest or lock. Inspect `frontend/package-lock.json` when qualifying the app,
and qualify the published SDK pin with the app's frozen lock.

| Tool/package | Role in this repository |
| --- | --- |
| React 18 / ReactDOM | Component state/effects and root rendering. |
| MUI 5 / Emotion / Sass | UI components, theme, and application styles. |
| Vite / TypeScript | Dev server and bundling / separate static checking. |
| Vitest | Offline regression suite. |
| `@bsv/sdk` | Wallet, identity, transaction, remittance, and cryptographic primitives. |
| `@bsv/message-box-client` | Peer payment and message transport client. |
| `@bsv/identity-react` / `@bsv/uhrp-react` | Identity discovery/display and hash-addressed media. |
| `@babbage/go` | Loaded only for ordinary sends on the two official HTTPS origins. Local and self-hosted copies use the wallet directly. |
| `qr-scanner` / `qrcode` | Camera decoding / QR generation helpers. |
| `react-toastify` | Outcome notifications. |
| `@p2ppsr/lars` / `@p2ppsr/cars-cli` | Root local/cloud orchestration. |

The frontend pins `@babbage/go` to `0.1.22`. Its funding dependency `satoshi-shop-client` resolves to `2.0.8` and supports the pinned SDK directly. Vite resolves both CommonJS and ES module consumers to the same SDK entry. [Funding tests](../frontend/src/utils/fundingCompatibility.test.ts) exercise the shop’s RPC, internalization and acknowledgement paths using a local transport stub. The [wallet request test](../frontend/src/utils/ActualFee.test.ts) guards the amount displayed to a customer against the real production adapter’s unsigned proposal.

The [session tests](../frontend/src/utils/peerPayProfile.test.ts) submit two synthetic hosted payments and reject both fee notifications. Each notice must reference its own payment and forbid extra relay charges. A failed fee notification must never start another payment.

PeerPay shows low funds in the existing payment form. It disables Go’s funding dialog and automatic retries. A confirmed incoming credit remains credited even when the separate return fails. A contradictory response, an interruption or a missing result leaves the reminder in place. The [transport tests](../frontend/src/utils/reviewedTransport.test.ts) exercise HTTP, HTTPS and local Wallet Wire session binding through the SDK using isolated replies.

From `frontend/`:

```sh
npm test
npx tsc --noEmit
npm run build
npm audit
```

The offline suite covers amounts, wallet bridges, the funding client, payment compatibility, interrupted inbox reads, duplicate submissions, return handling and telemetry. It runs on synthetic data. Use the [demo acceptance steps](demo.md) to check the actual wallet, service, browser and device.

The build reports a large-chunk warning. The workflow checks that the startup JavaScript stays within 2.2 MB. Re-run npm audit for current dependency findings and qualify wallet and identity flows after any migration.

## Configuration map

There is no documented `.env` interface in the current app. Configuration is in source and the deployment manifest:

| Location | Setting |
| --- | --- |
| [constants.ts](../frontend/src/utils/constants.ts) | Message Box host and network preset. Production and localhost default to mainnet. Staging hostnames select the Terra test network. |
| [peerPayClient.ts](../frontend/src/utils/peerPayClient.ts) | Wallet/client composition, logging disabled, wallet-unavailable title. |
| [telemetry.ts](../frontend/src/utils/telemetry.ts) | Usercom endpoint, source name, queue/sanitization policy. |
| [vite.config.mjs](../frontend/vite.config.mjs) | Port, dev-server exposure, output directory `build`. |
| [deployment-info.json](../deployment-info.json) | Frontend source directory and LARS/CARS configurations, both set to mainnet. |
| [frontend/package.json](../frontend/package.json) | Frontend release label used by telemetry. |

Changing the Message Box URL does not change the wallet's blockchain network or all underlying overlay defaults. An isolated environment requires compatible wallet, storage, messaging, discovery, and network configuration. No turnkey local mock wallet or isolated payment backend is included.

## Static build and preview

```sh
cd frontend
npm run build
npx vite preview --host 127.0.0.1
```

Serve the **contents of `frontend/build/`** through an HTTPS static host for an independent deployment. This app uses root-relative public assets; hosting under a URL subpath needs an explicit asset/base-path review. The root `frontend/index.html` is Vite's entry point; `frontend/public/index.html` is not where you add the application's module entry.

A successful static response checks hosting only. Validate the wallet bridge, identity lookup, contacts, inbox, camera, and payment lifecycle from the deployed origin. Browser origins affect permissions. Static frontend configuration and `VITE_*` values are public; never place a wallet private key or deploy credential in them.

## Root tooling: LARS and CARS

Optional orchestration setup starts at the repository root:

```sh
npm ci
npm run lars:config
```

`deployment-info.json` defines a frontend-only Local LARS configuration and an existing PeerPay CARS production project. The root scripts mean:

| Command | Actual script | Intended role |
| --- | --- | --- |
| `npm start` | `lars start` | Start configured local orchestration. |
| `npm run build` | `cars build 1` | Build the configured CARS artifact. |
| `npm run deploy` | `cars deploy now 1` | Existing deployment script; this can change a real project. |

LARS/CARS are optional for learning the frontend. Check the installed CLI help and provider requirements before using them. A fork must create its **own** project/configuration rather than deploying to the checked-in operator project. Review messaging, telemetry, wallet/network defaults, branding, and licensing as part of adapting a fork.

## Maintainer production workflow

[deploy.yaml](../.github/workflows/deploy.yaml) verifies pull requests targeting `master`. It deploys on pushes to `master` and manual dispatch. It installs root locked dependencies, installs CARS CLI 1.2.35 globally, builds configuration `1`, checks transport/project balance, and calls `cars release now 1`. It uses `CARS_PRIVATE_KEY` and optionally `CARS_WALLET_STORAGE` from GitHub repository secrets. Its balance check requires at least one satoshi or a node-reported billing exemption. It stops without funding the project on a shortfall. Do not run production commands to validate a README example.

Qualify the build and balance check together before updating the pinned deployment CLI. The deployment job requires the frontend tests, suite counts, TypeScript and bundle check to pass first. It checks that the CARS build did not change the verified frontend dependency files. A release command must succeed and emit `CARS_RELEASE_SUCCESS`; then corroborate the deployed revision and public assets and complete wallet-aware validation.

Documentation-only commits can use GitHub's `[skip ci]` commit marker to avoid the push-triggered production rollout. That skips CI too, so perform local documentation/example checks. Runtime or dependency changes require normal release validation. For the operated Evans Creek service, follow the operator's source-owned availability and rollback procedures; this frontend guide does not replace them.

Rollback is a reviewed source revert followed by the normal release path and live validation. A static application rollback does not reverse payments already created or change wallet records.
