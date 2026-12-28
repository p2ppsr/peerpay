// Store only whether a wallet check is needed, never payment data. A tab
// reload can interrupt a wallet call before the UI receives its outcome.
export function pendingReview(kind: 'send' | 'return') {
  const key = `peerpay:${kind}-unconfirmed:v1`
  return {
    read() {
      try { return sessionStorage.getItem(key) === '1' } catch { return false }
    },
    set(pending: boolean) {
      try {
        if (pending) sessionStorage.setItem(key, '1')
        else sessionStorage.removeItem(key)
      } catch { /* Continue with the visible in-memory guard. */ }
    }
  }
}

export class SendUnavailable extends Error {}

// A generic failure or a message saying "cancelled" cannot establish that
// no action was signed. Only explicit pre-sign refusals are safe to distinguish.
export function creationRefusal(error: unknown): string | undefined {
  if (error instanceof SendUnavailable) return 'No payment was sent. Check your connection, reload PeerPay and try again.'
  if (!error || typeof error !== 'object') return
  const e = error as Record<string, unknown>
  if (e.name !== 'PeerPaySettlementError' || e.stage !== 'wallet-create' || e.code !== 'brc29.build_failed') return
  if (e.walletCode === 'WERR_UNAUTHORIZED') return 'Payment not approved by your wallet.'
  if (e.walletCode === 'WERR_INSUFFICIENT_FUNDS') return 'Not enough funds. Check your balance and fees.'
}
