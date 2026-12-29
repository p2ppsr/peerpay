# Transaction proofs and portable bytes

[Back to concepts](../README.md)

## Raw transaction, BEEF, and AtomicBEEF

A raw transaction describes inputs and outputs. A receiver validating it may also need ancestry and evidence that earlier transactions were included in blocks. **BEEF** packages transactions with supporting information such as Merkle paths so that a receiver can work with a transaction graph rather than only a transaction ID. **AtomicBEEF** identifies one subject transaction within that packaging.

“Atomic” here names a serialization format. It does not make message delivery, wallet acceptance, acknowledgement, and refunds one database transaction.

Relevant references are [BRC-62 BEEF](https://github.com/bsv-blockchain/BRCs/blob/master/transactions/0062.md), [BRC-95 AtomicBEEF](https://github.com/bsv-blockchain/BRCs/blob/master/transactions/0095.md), and [BRC-67 SPV](https://github.com/bsv-blockchain/BRCs/blob/master/transactions/0067.md). SPV connects transaction ancestry and Merkle inclusion evidence to block-header information. Parsing a BEEF envelope is not the same as verifying scripts, proving current spendability, or counting confirmations.

PeerPay's parser checks format locally; the SDK/wallet's payment acceptance path performs the relevant transaction and output processing. Do not interpret a successful `Transaction.fromAtomicBEEF` call as permission to credit a user in an independent ledger.

## Bytes change shape at JavaScript transport boundaries

The same byte sequence can appear as a `number[]`, a `Uint8Array`, or a numeric-key object left by an older JSON bridge:

```js
JSON.stringify([1, 2, 3])                 // "[1,2,3]"
JSON.stringify(new Uint8Array([1, 2, 3])) // '{"0":1,"1":2,"2":3}'
```

Those are illustrative bytes, not a valid payment transaction. `JSON.parse` cannot infer that the second value should become an array. TypeScript type assertions also do not convert runtime data.

[byteArrayCompatibility.ts](../../frontend/src/utils/byteArrayCompatibility.ts) implements a narrow conversion contract:

| Input | Result |
| --- | --- |
| Dense array of integer bytes, each 0–255 | Return the same array. |
| `Uint8Array` | Copy to a number array. |
| Object with contiguous numeric keys starting at zero and byte values | Copy to a number array. |
| Sparse array/object, invalid values, another typed-array kind, unrelated shape | Return `undefined`; do not silently coerce values. |

The transaction parser additionally requires nonempty data. Shape recognition is deliberately separate from transaction validation. An empty generic object must not be treated as evidence of a valid transaction.

## Outgoing boundary: preserve the wallet interface

[walletCompatibility.ts](../../frontend/src/utils/walletCompatibility.ts) wraps `createAction` and normalizes `result.tx` and `result.signableTransaction.tx`. It preserves references when already portable and binds other methods to the original wallet, retaining their `this` context. Invalid shapes are left for downstream validation instead of being converted into fabricated transaction bytes.

This is an adapter pattern: contain representation differences at the external boundary instead of adding conversions to every UI component. It is intentionally narrow, not a recursive serializer for every possible wallet response. New wallet methods or SDK versions require their own compatibility review.

## Incoming boundary: parse before internalizing

[paymentTransaction.ts](../../frontend/src/utils/paymentTransaction.ts) follows this sequence:

1. Convert a supported byte representation and require nonempty bytes.
2. Try `Transaction.fromAtomicBEEF(bytes)`. If it succeeds, preserve the bytes and report `atomic`.
3. Otherwise parse a complete envelope with `Beef.fromBinaryStrict`. Reject duplicate transaction IDs. For plain BEEF, the last transaction must account for every other transaction through its dependencies. For a historical AtomicBEEF envelope with unrelated branches, use only the subject declared in the header and its own ancestry.
4. Re-encode as AtomicBEEF and check the subject ID again. Report `legacy-converted` on success or throw `InvalidPaymentTransactionError`.

[CompatiblePeerPayClient.ts](../../frontend/src/utils/CompatiblePeerPayClient.ts) applies this conversion to decrypted notices before the SDK binds them to a relay and again on the authenticated reread. The message, payment and token objects carry that binding. Keep them intact when accepting or returning a payment. A changed, missing or duplicate payment on reread must stop before credit or acknowledgement.

## Learn it without a wallet

Run the existing tests from `frontend/`:

```sh
npm test -- src/utils/paymentCompatibility.test.ts src/utils/walletCompatibility.test.ts
```

They exercise valid AtomicBEEF, legacy conversion, typed-array JSON recovery, unrelated-branch pruning, malformed bytes, and method binding. Their synthetic transactions test serialization, not real spendable funds. The [builder lab](../builder-lab.md#exercise-1-round-trip-a-transaction-envelope-offline) provides an executable exercise using the same boundary.
