import { Beef, Transaction, type AtomicBEEF } from '@bsv/sdk'
import { toPortableWalletBytes } from './byteArrayCompatibility'

export type PaymentTransactionFormat = 'atomic' | 'legacy-converted'

export class InvalidPaymentTransactionError extends Error {
  constructor() {
    super('This payment uses an invalid or unsupported transaction format.')
    this.name = 'InvalidPaymentTransactionError'
  }
}

function transactionBytes(value: unknown): number[] {
  const bytes = toPortableWalletBytes(value)
  if (bytes == null || bytes.length === 0) {
    throw new InvalidPaymentTransactionError()
  }
  return bytes
}

export function normalizePaymentTransaction(value: unknown): {
  transaction: AtomicBEEF
  format: PaymentTransactionFormat
} {
  const bytes = transactionBytes(value)
  try {
    Transaction.fromAtomicBEEF(bytes)
    return { transaction: bytes as AtomicBEEF, format: 'atomic' }
  } catch {
    // Historical notices can use plain BEEF or include unrelated branches.
  }

  try {
    const graph = Beef.fromBinaryStrict(bytes)
    const subject = graph.atomicTxid ?? graph.txs.at(-1)?.txid
    if (!subject || new Set(graph.txs.map(tx => tx.txid)).size !== graph.txs.length) {
      throw new InvalidPaymentTransactionError()
    }
    // Plain BEEF has no declared subject. Require every other record to
    // belong to the final transaction. Only a declared subject permits pruning.
    if (graph.atomicTxid == null && !graph.isAtomic(subject)) {
      throw new InvalidPaymentTransactionError()
    }
    // Conversion must not turn a missing parent into a usable payment.
    // The SDK permits partial ancestry unless explicitly disabled.
    const atomic = graph.findAtomicTransaction(subject)?.toAtomicBEEF(false)
    if (!atomic || Transaction.fromAtomicBEEF(atomic).id('hex') !== subject) {
      throw new InvalidPaymentTransactionError()
    }
    return { transaction: atomic, format: 'legacy-converted' }
  } catch {
    throw new InvalidPaymentTransactionError()
  }
}
