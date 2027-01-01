import { useEffect, useRef, useState } from 'react'
import { STANDARD_PAYMENT_MESSAGEBOX, type IncomingPayment } from '@bsv/message-box-client'
import { Hash, Transaction, Utils } from '@bsv/sdk'
import constants from './constants'
import { peerPayClient } from './peerPayClient'
import { WalletNetworkError } from './paymentReview'
import { InvalidPaymentTransactionError } from './paymentTransaction'
import { playSfx } from './sfx'
import { reportTelemetryError, reportTelemetryEvent } from './telemetry'

// A denied or interrupted wallet prompt must not reopen on navigation.
const pausedKey = 'peerpay:connect-manually:v1'
function needsConnection() {
  try { return localStorage.getItem(pausedKey) === '1' } catch { return false }
}
function pauseConnection(paused: boolean) {
  try {
    if (paused) localStorage.setItem(pausedKey, '1')
    else localStorage.removeItem(pausedKey)
  } catch { /* Automatic resume still requires an authenticated wallet. */ }
}

const relay = constants.messageboxURL
const digest = (parts: unknown[]) => Utils.toHex(Hash.sha256(JSON.stringify(parts)))

// Only opaque receipt fingerprints survive reload. This is a display guard, never
// authorization to accept, acknowledge or send on the user's behalf.
function completedPayments(identity: string, network: string) {
  const key = 'peerpay:completed:v2:' + digest([network, identity])
  // Separate keys keep a stale tab from replacing another output's warning.
  const reviewKey = 'peerpay:credit-review:v1:' + digest([network, identity]) + ':'
  const versions = new Map<string, string>()
  const review = new Map<string, 'accept' | 'return' | 'reviewed'>()
  const legacyKey = 'peerpay:completed:v1:' + digest([relay, identity])
  const ids = new WeakMap<IncomingPayment, string>()
  const envelope = (p: IncomingPayment) =>
    digest([p.sender, p.token.outputIndex ?? 0, Utils.toHex(Hash.sha256(p.token.transaction))])
  const id = (p: IncomingPayment) => {
    const known = ids.get(p)
    if (known) return known
    // Proofs, ancestry and relay IDs may change without creating a new output.
    // Use the decoded subject, never an unverified ID from notice metadata.
    let fingerprint: string
    try {
      const tx = Transaction.fromAtomicBEEF(p.token.transaction)
      fingerprint = digest([p.sender, tx.id('hex'), p.token.outputIndex ?? 0])
    } catch {
      // Leave unreadable notices for normal validation. One such notice
      // must not hide or block the rest of the inbox.
      fingerprint = digest(['invalid', envelope(p)])
    }
    ids.set(p, fingerprint)
    return fingerprint
  }
  const recent = new Set<string>()
  const legacy = new Set<string>()
  function restore(storageKey: string, target: Set<string>) {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
      if (Array.isArray(saved)) {
        for (const value of saved.slice(-256)) {
          if (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) target.add(value)
        }
      }
    } catch { /* A private browser can deny storage. Keep this session usable. */ }
  }
  function load() {
    restore(key, recent)
    // Older hashes can match only an exact envelope, never a changed proof.
    restore(legacyKey, legacy)
    try {
      const stored = new Map<string, string>()
      for (let i = 0; i < localStorage.length; i++) {
        const name = localStorage.key(i)
        if (!name?.startsWith(reviewKey)) continue
        const output = name.slice(reviewKey.length)
        const value = localStorage.getItem(name)
        if (value && /^[a-f0-9]{64}$/.test(output)) stored.set(output, value)
      }
      review.clear()
      versions.clear()
      for (const [output, value] of stored) {
        if (recent.has(output)) continue
        versions.set(output, value)
        const state = value.split(':')[0]
        review.set(output, state === 'return' || state === 'reviewed' ? state : 'accept')
      }
    } catch { /* Keep existing warnings if site storage becomes unavailable. */ }
  }
  load()
  return {
    id, review,
    dismiss(outputs: string[]) {
      for (const output of outputs) {
        const name = reviewKey + output
        const version = versions.get(output)
        try {
          if (version && localStorage.getItem(name) === version) {
            localStorage.setItem(name, 'reviewed:' + version.split(':')[1])
          }
        } catch { /* Never drop protection on a failed dismissal. */ }
      }
      load()
    },
    begin(p: IncomingPayment, checked: boolean) {
      const output = id(p)
      const name = reviewKey + output
      const seen = versions.get(output)
      load()
      const previous = versions.get(output)
      if (recent.has(output) || previous !== seen || (previous && !checked)) {
        return 'This payment changed. Check wallet history before taking further action.'
      }
      try {
        // A reload can interrupt the wallet before either success or failure.
        // Record uncertainty first. A marker is never evidence of credit.
        const nonce = crypto.getRandomValues(new Uint32Array(4)).join('-')
        const attempt = 'accept:' + nonce
        if (localStorage.getItem(name) !== (previous ?? null)) return 'Check wallet history before accepting this payment.'
        localStorage.setItem(name, attempt)
        if (localStorage.getItem(name) !== attempt) return 'Check wallet history before accepting this payment.'
        return (error: unknown, returning: boolean) => {
          try {
            if (localStorage.getItem(name) === attempt) {
              if (error instanceof WalletNetworkError || error instanceof InvalidPaymentTransactionError) {
                if (previous) localStorage.setItem(name, previous)
                else localStorage.removeItem(name)
              } else if (returning) {
                // rejectIncomingPayment failed before the return was initiated.
                localStorage.setItem(name, 'return:' + nonce)
              }
            }
          } catch { /* Leave the original warning in place. */ }
          load()
        }
      } catch {
        return 'Nothing started. Allow site storage so PeerPay can remember interrupted payments.'
      }
    },
    has(p: IncomingPayment) {
      return recent.has(id(p)) || (legacy.size > 0 && legacy.has(envelope(p)))
    },
    load,
    add(p: IncomingPayment) {
      load()
      recent.add(id(p))
      review.delete(id(p))
      try {
        // If saving completion fails the review marker must survive reopening.
        localStorage.setItem(key, JSON.stringify([...recent].slice(-256)))
        localStorage.removeItem(reviewKey + id(p))
      } catch { /* memory only */ }
    }
  }
}

export function useInbox() {
  const [receipts, setReceipts] = useState<IncomingPayment[]>([])
  async function clearReceipt(payment: IncomingPayment) {
    await peerPayClient.clearReceivedNotice(payment)
    setReceipts(previous => previous.filter(item => item !== payment))
  }

  const [payments, setPayments] = useState<IncomingPayment[]>([])
  const [inboxStatus, setInboxStatus] = useState<'connecting' | 'disconnected' | 'loading' | 'ready' | 'failed'>('connecting')
  const [connectionHint, setConnectionHint] = useState<string>()
  const [offline, setOffline] = useState(() => navigator.onLine === false)
  const [unreadable, setUnreadable] = useState(false)
  const [liveFailed, setLiveFailed] = useState(false)
  const current = useRef(new Map<string, IncomingPayment>())
  const unlisted = useRef(new Map<string, IncomingPayment>())
  const completed = useRef<ReturnType<typeof completedPayments> | null>(null)
  const refresh = useRef(() => {})

  function dismissCreditReminder(outputs: string[]) {
    // Never clear protection. The same output can reappear on another relay.
    completed.current?.dismiss(outputs.filter(output => !current.current.has(output)))
    setPayments([...current.current.values()])
  }

  function beginCredit(payment: IncomingPayment, checked = false) {
    const attempt = completed.current?.begin(payment, checked)
    if (typeof attempt !== 'function') {
      setPayments([...current.current.values()])
      return attempt ?? 'Connect your wallet first.'
    }
    return (error: unknown, returning = false) => {
      attempt(error, returning)
      setPayments([...current.current.values()])
    }
  }

  function finish(payment: IncomingPayment) {
    completed.current?.add(payment)
    for (const [key, candidate] of current.current) {
      if (candidate === payment || completed.current?.has(candidate)) {
        unlisted.current.delete(key)
        current.current.delete(key)
      }
    }
    setPayments([...current.current.values()])
  }

  useEffect(() => {
    let active = true
    let request = 0
    // A completed paginated read can supersede a pending push only if
    // that push predates the read. Keep replacements received mid-read
    // protected even if the new output is accepted before the last page.
    const pushedDeliveries = new Set<string>()
    const pushedOutputs = new Set<string>()
    let reading = false
    let subscribed = false
    let connecting = false
    let interrupted = false
    let timeout: ReturnType<typeof setTimeout>
    let controller: AbortController | undefined

    // Retain the exact SDK objects, including the client's relay binding.
    function live(payment: IncomingPayment) {
      const markers = completed.current
      if (!active || !markers) return
      const key = markers.id(payment)
      if (reading) {
        pushedDeliveries.add(payment.messageId)
        pushedOutputs.add(key)
      }
      for (const [previousKey, previous] of current.current) {
        if (previousKey !== key && previous.messageId === payment.messageId) {
          current.current.delete(previousKey)
          unlisted.current.delete(previousKey)
        }
      }
      setReceipts(previous => previous.filter(item => item.messageId !== payment.messageId))
      if (markers.has(payment)) {
        current.current.delete(key)
        unlisted.current.delete(key)
        setPayments([...current.current.values()])
        return
      }
      // A new proof can make an uncredited output usable. Keep the newest
      // authenticated object, including its binding for the SDK's fresh read.
      const update = current.current.get(key)
      unlisted.current.set(key, payment)
      current.current.set(key, payment)
      setPayments([...current.current.values()])
      if (update) return
      void playSfx('live')
      reportTelemetryEvent('payment.live_received', { surface: 'inbox' })
    }

    async function listen() {
      if (connecting || (subscribed && !interrupted)) return
      connecting = true
      try {
        await peerPayClient.initializeConnection(relay)
        if (!active) return
        if (subscribed) {
          // A refusal clears room membership, not the SDK's wrapper callback.
          await peerPayClient.joinRoom(STANDARD_PAYMENT_MESSAGEBOX, relay)
        } else {
          await peerPayClient.listenForLivePayments({ overrideHost: relay, onPayment: live })
        }
        if (!active) {
          await peerPayClient.disconnectWebSocket()
          return
        }
        subscribed = true
        interrupted = false
        setLiveFailed(false)
      } catch (error) {
        if (!active) return
        setLiveFailed(true)
        reportTelemetryError('payments.live_listener_failed', error, { surface: 'inbox' })
      } finally {
        connecting = false
      }
    }

    async function read(background = false) {
      const n = ++request
      pushedDeliveries.clear()
      pushedOutputs.clear()
      controller?.abort()
      controller = new AbortController()
      const { signal } = controller
      reading = true
      if (!background) setInboxStatus(completed.current ? 'loading' : 'connecting')
      clearTimeout(timeout)
      let stage: 'network' | 'identity' = 'network'
      function fail(error: unknown, timedOut = false) {
        if (!active || n !== request) return
        ++request
        controller?.abort()
        clearTimeout(timeout)
        reading = false
        if (!completed.current) {
          setConnectionHint(timedOut
            ? 'Your wallet hasn’t responded. Check for a request in your wallet before reconnecting.'
            : error instanceof WalletNetworkError ? error.message : undefined)
          setInboxStatus('disconnected')
          reportTelemetryEvent('payments.wallet_connection_failed', {
            surface: 'inbox', severity: 'warn', context: { stage, timedOut }
          })
          return
        }
        setInboxStatus('failed')
        reportTelemetryError('payments.inbox_load_failed', error, { surface: 'inbox' })
      }
      timeout = setTimeout(() => fail(new Error('Inbox request timed out'), true), 20_000)
      try {
        if (!completed.current) {
          pauseConnection(true)
          // Check before SDK initialization caches the wallet identity.
          const network = await peerPayClient.receiptNetwork()
          if (!active || n !== request) return
          stage = 'identity'
          await peerPayClient.init()
          if (!active || n !== request) return
          const identity = await peerPayClient.getIdentityKey()
          if (!active || n !== request) return
          completed.current = completedPayments(identity, network)
          pauseConnection(false)
          setInboxStatus('loading')
        }
        void listen()
        const list: IncomingPayment[] = []
        let offset = 0
        let skipped = false
        for (;;) {
          const page = await peerPayClient.listIncomingPaymentsPage({ host: relay, offset, limit: 100, signal })
          if (!active || n !== request) return
          list.push(...page.payments)
          if (page.skipped > 0) skipped = true
          if (!page.hasMore) break
          offset = page.nextOffset
        }
        const markers = completed.current
        markers.load()
        const next = new Map<string, IncomingPayment>()
        // A refreshed proof can use a different delivery ID. A reused ID
        // can name a different output. An unrelated push may still be absent.
        const listed = list.filter(payment =>
          !pushedDeliveries.has(payment.messageId) && !pushedOutputs.has(markers.id(payment))
        )
        const deliveries = new Set(listed.map(payment => payment.messageId))
        for (const payment of listed) {
          const key = markers.id(payment)
          unlisted.current.delete(key)
          if (!markers.has(payment)) next.set(key, payment)
        }
        for (const [key, payment] of unlisted.current) {
          if (deliveries.has(payment.messageId) || markers.has(payment)) unlisted.current.delete(key)
          else next.set(key, payment)
        }
        clearTimeout(timeout)
        reading = false
        setReceipts(listed.filter(payment => markers.has(payment)))
        current.current = next
        setPayments([...next.values()])
        setUnreadable(skipped)
        setInboxStatus('ready')
        reportTelemetryEvent('payments.inbox_loaded', {
          surface: 'inbox', context: { paymentCount: next.size }
        })
      } catch (error) {
        fail(error)
      }
    }

    const stop = peerPayClient.onLiveStatus(({ state, rooms }) => {
      if (!active || !subscribed) return
      if (state === 'reconnecting' || state === 'closed' || (state === 'live' && rooms?.length === 0)) {
        interrupted = true
        setLiveFailed(true)
      } else if (state === 'live' && interrupted) {
        interrupted = false
        setLiveFailed(false)
        if (!connecting) void read()
      }
    })
    const connectivity = () => setOffline(navigator.onLine === false)
    const resume = () => {
      connectivity()
      if (completed.current) void read()
    }
    const visible = () => { if (!document.hidden) resume() }
    const restore = (event: PageTransitionEvent) => { if (event.persisted) resume() }
    refresh.current = () => { if (!reading || completed.current) void read() }
    window.addEventListener('offline', connectivity)
    window.addEventListener('online', resume)
    window.addEventListener('pageshow', restore)
    document.addEventListener('visibilitychange', visible)
    // A healthy socket alone cannot prove that every relay forwarded its queue.
    const poll = setInterval(() => {
      if (!reading && !document.hidden && completed.current) void read(true)
    }, 60_000)
    // The browser may misreport connectivity. Skip the automatic wallet
    // prompt when offline, keeping an explicit connection available.
    if (needsConnection() || navigator.onLine === false) setInboxStatus('disconnected')
    else void read()
    return () => {
      active = false
      controller?.abort()
      refresh.current = () => {}
      clearInterval(poll)
      clearTimeout(timeout)
      window.removeEventListener('offline', connectivity)
      window.removeEventListener('online', resume)
      window.removeEventListener('pageshow', restore)
      document.removeEventListener('visibilitychange', visible)
      stop?.()
      if (subscribed || connecting) void peerPayClient.disconnectWebSocket().catch(() => {})
    }
  }, [])

  return {
    payments, receipt: receipts[0], clearReceipt, paymentKey: completed.current?.id, inboxStatus, liveFailed, unreadable,
    creditReview: completed.current?.review, beginCredit, dismissCreditReminder,
    connectionHint: offline ? 'You may be offline. Check your internet connection, then connect your wallet.' : connectionHint,
    refresh: () => refresh.current(), finish
  }
}
