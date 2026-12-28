import { useEffect, useRef, useState } from 'react'
import { STANDARD_PAYMENT_MESSAGEBOX, type IncomingPayment } from '@bsv/message-box-client'
import { Hash, Utils } from '@bsv/sdk'
import constants from './constants'
import { peerPayClient } from './peerPayClient'
import { playSfx } from './sfx'
import { reportTelemetryError, reportTelemetryEvent } from './telemetry'

const relay = constants.messageboxURL
const digest = (parts: unknown[]) => Utils.toHex(Hash.sha256(JSON.stringify(parts)))

// Only opaque receipt fingerprints survive reload. This is a display guard, never
// authorization to accept, acknowledge or send on the user's behalf.
function completedPayments(identity: string) {
  const key = 'peerpay:completed:v1:' + digest([relay, identity])
  const id = (p: IncomingPayment) => digest([p.sender, p.messageId, p.token.outputIndex ?? 0])
  const tx = (p: IncomingPayment) => Utils.toHex(Hash.sha256(p.token.transaction))
  const recent = new Map<string, string>()
  function load() {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
      if (Array.isArray(saved)) {
        for (const value of saved.slice(-256)) {
          if (Array.isArray(value) && value.length === 2 &&
              value.every(item => typeof item === 'string' && /^[a-f0-9]{64}$/.test(item))) {
            recent.set(value[0], value[1])
          }
        }
      }
    } catch { /* A private browser can deny storage. Keep this session usable. */ }
  }
  load()
  return {
    has(p: IncomingPayment) {
      const previous = recent.get(id(p))
      return previous !== undefined && previous === tx(p)
    },
    load,
    add(p: IncomingPayment) {
      load()
      recent.delete(id(p))
      recent.set(id(p), tx(p))
      try { localStorage.setItem(key, JSON.stringify([...recent].slice(-256))) } catch { /* memory only */ }
    }
  }
}

type LiveStatus = { state: string, rooms?: readonly string[] }
type ClientWithStatus = { onLiveStatus?: (listen: (status: LiveStatus) => void) => () => void }

export function useInbox() {
  const [payments, setPayments] = useState<IncomingPayment[]>([])
  const [inboxStatus, setInboxStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [liveFailed, setLiveFailed] = useState(false)
  const current = useRef(new Map<string, IncomingPayment>())
  const unlisted = useRef(new Map<string, IncomingPayment>())
  const completed = useRef<ReturnType<typeof completedPayments> | null>(null)
  const refresh = useRef(() => {})

  function finish(payment: IncomingPayment) {
    completed.current?.add(payment)
    unlisted.current.delete(payment.messageId)
    current.current.delete(payment.messageId)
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

    // Retain the exact SDK objects, including the client's relay binding.
    function live(payment: IncomingPayment) {
      if (!active || completed.current?.has(payment)) return
      if (current.current.has(payment.messageId)) return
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
        if (!active) return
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
      reading = true
      if (!background) setInboxStatus('loading')
      clearTimeout(timeout)
      function fail(error: unknown) {
        if (!active || n !== request) return
        ++request
        clearTimeout(timeout)
        reading = false
        setInboxStatus('failed')
        reportTelemetryError('payments.inbox_load_failed', error, { surface: 'inbox' })
      }
      timeout = setTimeout(() => fail(new Error('Inbox request timed out')), 20_000)
      try {
        if (!completed.current) {
          await peerPayClient.init()
          if (!active || n !== request) return
          const identity = await peerPayClient.getIdentityKey()
          if (!active || n !== request) return
          completed.current = completedPayments(identity)
        }
        void listen()
        const list = await peerPayClient.listIncomingPayments(relay)
        if (!active || n !== request) return
        completed.current.load()
        const next = new Map<string, IncomingPayment>()
        // A live push may precede the HTTP view, even across a failed read.
        // Once it has appeared in a list, a later removal is authoritative.
        for (const payment of list) unlisted.current.delete(payment.messageId)
        for (const payment of [...list, ...unlisted.current.values()]) {
          if (!completed.current.has(payment)) next.set(payment.messageId, payment)
        }
        clearTimeout(timeout)
        reading = false
        current.current = next
        setPayments([...next.values()])
        setInboxStatus('ready')
        reportTelemetryEvent('payments.inbox_loaded', {
          surface: 'inbox', context: { paymentCount: next.size }
        })
      } catch (error) {
        fail(error)
      }
    }

    const stop = (peerPayClient as ClientWithStatus).onLiveStatus?.(({ state, rooms }) => {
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
    const resume = () => { void read() }
    const visible = () => { if (!document.hidden) resume() }
    const restore = (event: PageTransitionEvent) => { if (event.persisted) resume() }
    refresh.current = resume
    window.addEventListener('online', resume)
    window.addEventListener('pageshow', restore)
    document.addEventListener('visibilitychange', visible)
    // A healthy socket alone cannot prove that every relay forwarded its queue.
    const poll = setInterval(() => {
      if (!reading && !document.hidden && completed.current) void read(true)
    }, 60_000)
    resume()
    return () => {
      active = false
      refresh.current = () => {}
      clearInterval(poll)
      clearTimeout(timeout)
      window.removeEventListener('online', resume)
      window.removeEventListener('pageshow', restore)
      document.removeEventListener('visibilitychange', visible)
      stop?.()
      if (subscribed) void peerPayClient.disconnectWebSocket().catch(() => {})
    }
  }, [])

  return { payments, inboxStatus, liveFailed, refresh: () => refresh.current(), finish }
}
