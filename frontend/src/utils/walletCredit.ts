import { Transaction, type WalletInterface } from '@bsv/sdk'
import type { IncomingPayment } from '@bsv/message-box-client'

// Query only PeerPay history. Unspent-output lists omit credits that have
// already been spent. The wallet may aggregate several outputs in one action.
export async function hasCredit(wallet: WalletInterface, payment: IncomingPayment): Promise<boolean> {
  const tx = Transaction.fromAtomicBEEF(payment.token.transaction)
  const txid = tx.id('hex')
  const index = payment.token.outputIndex ?? 0
  const output = tx.outputs[index]
  if (!output || payment.token.amount !== output.satoshis) throw new Error('Invalid payment output')

  const seen = new Set<string>()
  const limit = 100
  let total: number | undefined
  let found = false
  do {
    const { actions, totalActions } = await wallet.listActions({
      labels: ['peerpay'], includeLabels: true, includeOutputs: true, includeOutputLockingScripts: true,
      limit, offset: seen.size
    })
    total ??= totalActions
    if (!Number.isSafeInteger(total) || total !== totalActions || total < 0 ||
        !Array.isArray(actions) || actions.length !== Math.min(limit, total - seen.size)) {
      throw new Error('Incomplete wallet history')
    }
    for (const action of actions) {
      const id = action.txid.toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(id) || seen.has(id) || !Array.isArray(action.labels) ||
          !action.labels.includes('peerpay') || !Array.isArray(action.outputs)) {
        throw new Error('Ambiguous wallet history')
      }
      seen.add(id)
      if (id !== txid) continue
      const matches = action.outputs.filter(row => row.outputIndex === index)
      if (matches.length !== 1 || action.isOutgoing !== false ||
          !['completed', 'unproven'].includes(action.status) || matches[0].basket !== 'default' ||
          matches[0].satoshis !== output.satoshis ||
          matches[0].lockingScript?.toLowerCase() !== output.lockingScript.toHex()) {
        throw new Error('Unverified wallet credit')
      }
      found = true
    }
  } while (seen.size < total)
  return found
}
