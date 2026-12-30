import { useEffect, useRef, useState } from 'react'
import { STANDARD_PAYMENT_MESSAGEBOX, type IncomingPayment } from '@bsv/message-box-client'
import { Hash, Transaction, Utils } from '@bsv/sdk'
import constants from './constants'
import { peerPayClient } from './peerPayClient'
import { WalletNetworkError } from './paymentReview'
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
  }
  load()
  return {
    id,
    has(p: IncomingPayment) {
      return recent.has(id(p)) || (legacy.size > 0 && legacy.has(envelope(p)))
    },
    load,
    add(p: IncomingPayment) {
      load()
      recent.add(id(p))
      try { localStorage.setItem(key, JSON.stringify([...recent].slice(-256))) } catch { /* memory only */ }
    }
  }
}

function sameNotice(a: IncomingPayment, b: IncomingPayment) {
  return a.messageId === b.messageId &&
    a.token.transaction.length === b.token.transaction.length &&
    a.token.transaction.every((byte, i) => byte === b.token.transaction[i])
}

export function useInbox() {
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
    let reading = false
    let subscribed = false
    let connecting = false
    let interrupted = false
    let timeout: ReturnType<typeof setTimeout>
    let controller: AbortController | undefined

    // Retain the exact SDK objects, including the client's relay binding.
    function live(payment: IncomingPayment) {
      const markers = completed.current
      if (!active || !markers || markers.has(payment)) return
      const key = markers.id(payment)
      // A new proof can make an uncredited output usable. Keep the newest
      // authenticated object, including its binding for the SDK's fresh read.
      const update = current.current.get(key)
      if (update && sameNotice(update, payment)) return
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
        completed.current.load()
        const next = new Map<string, IncomingPayment>()
        // The relay lists oldest first. Keep one row per output with the
        // latest proof. A late read must not displace a newer live notice.
        for (const payment of list) {
          const key = completed.current.id(payment)
          const pending = unlisted.current.get(key)
          if (pending && sameNotice(pending, payment)) unlisted.current.delete(key)
          if (!completed.current.has(payment)) next.set(key, payment)
        }
        for (const [key, payment] of unlisted.current) {
          if (!completed.current.has(payment)) next.set(key, payment)
        }
        clearTimeout(timeout)
        reading = false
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
    payments, paymentKey: completed.current?.id, inboxStatus, liveFailed, unreadable,
    connectionHint: offline ? 'You may be offline. Check your internet connection, then connect your wallet.' : connectionHint,
    refresh: () => refresh.current(), finish
  }
}
