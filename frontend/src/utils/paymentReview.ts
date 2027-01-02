// Leave only an opaque attempt marker, never a key, amount or transaction.
// A late result from an old tab must not clear a newer attempt.
export function pendingReview(kind: 'send' | 'return') {
  const key = `peerpay:${kind}-unconfirmed:v1`
  function read(): string | null {
    try {
      const marker = localStorage.getItem(key)
      if (marker) return marker
    } catch { /* begin() checks availability before any new send. */ }
    // Carry forward the previous version's tab-only flag.
    try {
      if (sessionStorage.getItem(key) === '1') {
        try {
          localStorage.setItem(key, '1')
          sessionStorage.removeItem(key)
        } catch { /* Leave the tab marker in place. */ }
        return '1'
      }
    } catch { /* Storage can be unavailable in private browser contexts. */ }
    return null
  }
  return {
    read,
    begin() {
      const existing = read()
      if (existing) return { pending: existing }
      try {
        const marker = crypto.getRandomValues(new Uint32Array(4)).join('-')
        localStorage.setItem(key, marker)
        const saved = localStorage.getItem(key)
        if (saved === marker) return { marker }
        return { pending: saved }
      } catch { return { pending: null } }
    },
    clear(marker: string) {
      try {
        if (localStorage.getItem(key) === marker) localStorage.removeItem(key)
        if (marker === '1') sessionStorage.removeItem(key)
      } catch { /* Leave the review visible on the next visit. */ }
      return read()
    }
  }
}

export const insufficientFunds = 'Not enough funds. Check your balance and fees.'
export class SendUnavailable extends Error {}
export class InboxUnavailable extends Error {}
export class AlreadyReceived extends Error {
  constructor() { super('Already received. Nothing was sent.') }
}
export class CreditCheckFailed extends Error {
  constructor() { super('Couldn’t verify this payment. Check your wallet history before trying again.') }
}
export class WalletNetworkError extends Error {}

// A generic failure or a message saying "cancelled" cannot establish that
// no action was signed. Only explicit pre-sign refusals are safe to distinguish.
export function creationRefusal(error: unknown, action: 'send' | 'return' = 'send'): string | undefined {
  if (error instanceof InboxUnavailable) {
    const reason = 'We couldn’t confirm delivery without an extra fee.'
    return action === 'return'
      ? `${reason} Contact the sender.`
      : `Nothing sent. ${reason} Check with the recipient before trying again.`
  }
  if (error instanceof WalletNetworkError) return error.message
  if (error instanceof SendUnavailable) return 'No payment was sent. Check your connection, reload PeerPay and try again.'
  if (!error || typeof error !== 'object') return
  const e = error as Record<string, unknown>
  if (e.name !== 'PeerPaySettlementError' || e.stage !== 'wallet-create' || e.code !== 'brc29.build_failed') return
  if (e.walletCode === 'WERR_UNAUTHORIZED') {
    return action === 'return' ? 'Your wallet did not approve it.' : 'Payment not approved by your wallet.'
  }
  if (e.walletCode === 'WERR_INSUFFICIENT_FUNDS') return insufficientFunds
}
