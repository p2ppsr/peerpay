import { useEffect, useRef, useState } from 'react'
import { STANDARD_PAYMENT_MESSAGEBOX, type IncomingPayment } from '@bsv/message-box-client'
import { Hash, Utils } from '@bsv/sdk'
import constants from './constants'
import { peerPayClient } from './peerPayClient'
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
function completedPayments(identity: string) {
  const key = 'peerpay:completed:v1:' + digest([relay, identity])
  // A relay can reuse an ID for another payment or redeliver the same
  // transaction under a new ID. Tie suppression to the actual payment bytes.
  const ids = new WeakMap<IncomingPayment, string>()
  const id = (p: IncomingPayment) => {
    const known = ids.get(p)
    if (known) return known
    const fingerprint = digest([p.sender, p.token.outputIndex ?? 0, Utils.toHex(Hash.sha256(p.token.transaction))])
    ids.set(p, fingerprint)
    return fingerprint
  }
  const recent = new Set<string>()
  function load() {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
      if (Array.isArray(saved)) {
        for (const value of saved.slice(-256)) {
          if (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) recent.add(value)
        }
      }
    } catch { /* A private browser can deny storage. Keep this session usable. */ }
  }
  load()
  return {
    id,
    has(p: IncomingPayment) {
      return recent.size > 0 && recent.has(id(p))
    },
    load,
    add(p: IncomingPayment) {
      load()
      recent.add(id(p))
      try { localStorage.setItem(key, JSON.stringify([...recent].slice(-256))) } catch { /* memory only */ }
    }
  }
}

export function useInbox() {
  const [payments, setPayments] = useState<IncomingPayment[]>([])
  const [inboxStatus, setInboxStatus] = useState<'connecting' | 'disconnected' | 'loading' | 'ready' | 'failed'>('connecting')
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
      if (!active || completed.current?.has(payment)) return
      if (current.current.has(payment.messageId)) return
      const markers = completed.current
      if (markers && [...current.current.values()].some(p => markers.id(p) === markers.id(payment))) return
      unlisted.current.set(payment.messageId, payment)
      current.current.set(payment.messageId, payment)
      setPayments([...current.current.values()])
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
      function fail(error: unknown) {
        if (!active || n !== request) return
        ++request
        controller?.abort()
        clearTimeout(timeout)
        reading = false
        if (!completed.current) {
          setInboxStatus('disconnected')
          reportTelemetryEvent('payments.wallet_connection_failed', { surface: 'inbox', severity: 'warn' })
          return
        }
        setInboxStatus('failed')
        reportTelemetryError('payments.inbox_load_failed', error, { surface: 'inbox' })
      }
      timeout = setTimeout(() => fail(new Error('Inbox request timed out')), 20_000)
      try {
        if (!completed.current) {
          pauseConnection(true)
          await peerPayClient.init()
          if (!active || n !== request) return
          const identity = await peerPayClient.getIdentityKey()
          if (!active || n !== request) return
          completed.current = completedPayments(identity)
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
        // A live push may precede the HTTP view, even across a failed read.
        // Once it has appeared in a list, a later removal is authoritative.
        for (const payment of list) unlisted.current.delete(payment.messageId)
        const seen = new Set<string>()
        for (const payment of [...list, ...unlisted.current.values()]) {
          const key = completed.current.id(payment)
          if (completed.current.has(payment) || seen.has(key)) continue
          next.set(payment.messageId, payment)
          seen.add(key)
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
    const resume = () => { if (completed.current) void read() }
    const visible = () => { if (!document.hidden) resume() }
    const restore = (event: PageTransitionEvent) => { if (event.persisted) resume() }
    refresh.current = () => { if (!reading || completed.current) void read() }
    window.addEventListener('online', resume)
    window.addEventListener('pageshow', restore)
    document.addEventListener('visibilitychange', visible)
    // A healthy socket alone cannot prove that every relay forwarded its queue.
    const poll = setInterval(() => {
      if (!reading && !document.hidden && completed.current) void read(true)
    }, 60_000)
    if (needsConnection()) setInboxStatus('disconnected')
    else void read()
    return () => {
      active = false
      controller?.abort()
      refresh.current = () => {}
      clearInterval(poll)
      clearTimeout(timeout)
      window.removeEventListener('online', resume)
      window.removeEventListener('pageshow', restore)
      document.removeEventListener('visibilitychange', visible)
      stop?.()
      if (subscribed || connecting) void peerPayClient.disconnectWebSocket().catch(() => {})
    }
  }, [])

  return { payments, inboxStatus, liveFailed, unreadable, refresh: () => refresh.current(), finish }
}
