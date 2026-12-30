// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Hash, LockingScript, MerklePath, Transaction, Utils } from '@bsv/sdk'
import type { IncomingPayment } from '@bsv/message-box-client'
import App from './App'
import { WalletNetworkError } from './utils/paymentReview'
import { reportTelemetryEvent } from './utils/telemetry'
import { toast } from 'react-toastify'

const client = vi.hoisted(() => ({
  listIncomingPaymentsPage: vi.fn(), init: vi.fn(), getIdentityKey: vi.fn(), receiptNetwork: vi.fn(),
  listenForLivePayments: vi.fn(), initializeConnection: vi.fn(), disconnectWebSocket: vi.fn(),
  acceptPayment: vi.fn(), rejectPayment: vi.fn(), sendPayment: vi.fn(), onLiveStatus: vi.fn(), joinRoom: vi.fn()
}))
vi.mock('./utils/peerPayClient', () => ({ peerPayClient: client, sendReturn: client.sendPayment }))
vi.mock('./utils/constants', () => ({ default: { messageboxURL: 'https://relay.invalid' } }))
vi.mock('./utils/telemetry', () => ({ reportTelemetryEvent: vi.fn(), reportTelemetryError: vi.fn(), amountBand: vi.fn() }))
vi.mock('./utils/sfx', () => ({ playSfx: vi.fn() }))
vi.mock('./components/RecentlySentList', () => ({ default: () => null }))
vi.mock('./components/PaymentForm', () => ({ default: () => null }))
vi.mock('@bsv/identity-react', () => ({ IdentityCard: () => 'Example sender' }))
vi.mock('react-toastify', () => ({ toast: { info: vi.fn(), success: vi.fn(), error: vi.fn() } }))

// Real App, list, acceptance wrapper and parser. No wallet or network.
function fixture(messageId: string, amount = 100): IncomingPayment {
  const tx = new Transaction()
  tx.addOutput({ satoshis: amount, lockingScript: LockingScript.fromHex('51') })
  return {
    messageId, sender: '02' + '11'.repeat(32),
    token: { amount, transaction: tx.toAtomicBEEF(), customInstructions: { derivationPrefix: 'AQ==', derivationSuffix: 'Ag==' } }
  }
}
const first = fixture('first')
const second = fixture('second', 200)
const accepted = { paymentResult: { accepted: true } }
const failure = new Error('offline')
let read: ReturnType<typeof Promise.withResolvers<IncomingPayment[]>>
let live: (payment: IncomingPayment) => void
let status: (change: { state: string, rooms?: string[] }) => void
let root: Root
const rows = () => Array.from(document.querySelectorAll('li'))
const button = (name: string) => {
  const el = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.match(name === 'Accept' ? /^Accept$/ : new RegExp('^' + name)))
  if (!el) throw Error('Missing control: ' + name)
  return el
}
const click = (name: string) => act(async () => button(name).click())
const mount = async () => {
  root = createRoot(document.body.appendChild(document.createElement('main')))
  await act(async () => root.render(<App />))
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  localStorage.clear()
  sessionStorage.clear()
  client.getIdentityKey.mockResolvedValue('fixture-wallet')
  client.receiptNetwork.mockResolvedValue('main')
  client.disconnectWebSocket.mockResolvedValue(undefined)
  client.onLiveStatus.mockImplementation(fn => { status = fn; return () => {} })
  client.listenForLivePayments.mockImplementation(({ onPayment }) => { live = onPayment })
  client.listIncomingPaymentsPage.mockImplementation(() => {
    read = Promise.withResolvers<IncomingPayment[]>()
    return read.promise.then(payments => ({ payments, hasMore: false, skipped: 0 }))
  })
  client.acceptPayment.mockResolvedValue(accepted)
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

it('offers an accessible read retry instead of false emptiness, and shows a verified empty inbox', async () => {
  await mount()
  await act(async () => read.reject(failure))
  expect(document.querySelector('[role=alert]')?.textContent).toContain('incoming payments')
  expect(document.body.textContent).not.toContain('No incoming payments')
  await click('Try again')
  expect(document.querySelector('[role=progressbar]')).toBeTruthy()
  await act(async () => read.resolve([]))
  expect(document.body.textContent).toContain('No incoming payments')
  expect(client.listIncomingPaymentsPage).toHaveBeenCalledTimes(2)
  expect(client.listenForLivePayments).toHaveBeenCalledTimes(1)
  expect(client.acceptPayment).not.toHaveBeenCalled()
  expect(client.sendPayment).not.toHaveBeenCalled()
})

for (const mode of ['initial', 'retry']) {
  it.each([
    { name: 'empty', list: [], count: 1 },
    { name: 'different', list: [second], count: 2 },
    { name: 'duplicate', list: [first, first], count: 1 }
  ])('keeps a live arrival across a late $name ' + mode + ' result', async ({ list, count }) => {
    await mount()
    if (mode === 'retry') {
      await act(async () => read.reject(failure))
      await click('Try again')
    }
    await act(async () => { live(first); live(first) })
    await act(async () => read.resolve(list))
    expect(rows()).toHaveLength(count)
    expect(rows().some(row => row.textContent?.includes('100 sats'))).toBe(true)
  })

  it('suppresses completed rows in a delayed ' + mode + ' result and duplicate notification', async () => {
    await mount()
    if (mode === 'retry') {
      await act(async () => read.reject(failure))
      await click('Try again')
    }
    await act(async () => live(first))
    await click('Accept')
    expect(rows()).toHaveLength(0)
    await act(async () => { read.resolve([first]); live(first) })
    expect(rows()).toHaveLength(0)
    expect(client.acceptPayment).toHaveBeenCalledTimes(1)
  })
}

it('preserves existing live rows on another failure and reconnects a failed listener only once', async () => {
  client.listenForLivePayments.mockRejectedValueOnce(failure)
  await mount()
  await act(async () => read.resolve([first]))
  expect(document.querySelector('[role=alert]')?.textContent).toMatch(/live/i)
  await click('Try again')
  await act(async () => { live(second); read.reject(failure) })
  expect(rows()).toHaveLength(2)
  await click('Try again')
  expect(client.listenForLivePayments).toHaveBeenCalledTimes(2)
  expect(client.sendPayment).not.toHaveBeenCalled()
})

it('catches up by reading once when a disconnected listener comes back', async () => {
  await mount()
  await act(async () => read.resolve([]))
  await act(async () => status({ state: 'reconnecting' }))
  expect(document.body.textContent).not.toContain('No incoming payments')
  await act(async () => { status({ state: 'live' }); status({ state: 'live' }) })
  expect(client.listIncomingPaymentsPage).toHaveBeenCalledTimes(2)
  await act(async () => read.resolve([first]))
  expect(rows()).toHaveLength(1)
  expect(client.listenForLivePayments).toHaveBeenCalledTimes(1)
})

it('checks the queue on resume and ignores an older response', async () => {
  await mount()
  const stale = read
  await act(async () => { window.dispatchEvent(new Event('online')) })
  await act(async () => read.resolve([first]))
  await act(async () => stale.resolve([]))
  expect(client.listIncomingPaymentsPage).toHaveBeenCalledTimes(2)
  expect(rows()).toHaveLength(1)
})

it('forwards the exact SDK object so the relay remains bound on individual acceptance', async () => {
  await mount()
  await act(async () => read.resolve([first]))
  await click('Accept')
  expect(client.acceptPayment.mock.calls[0][0]).toBe(first)
})

it('keeps an unconfirmed row, blocks a concurrent bulk action, and makes no refund on a tiny payment', async () => {
  const pending = Promise.withResolvers<unknown>()
  client.acceptPayment.mockReturnValueOnce(pending.promise)
  await mount()
  await act(async () => read.resolve([first, second]))
  expect(button('Return').disabled).toBe(true)
  await act(async () => rows()[0].querySelector('button')!.click())
  expect(button('Accept All').disabled).toBe(true)
  await act(async () => pending.resolve({ paymentResult: { accepted: false } }))
  expect(toast.error).toHaveBeenCalledWith('Check wallet history to see if this payment was added.')
  expect(rows()).toHaveLength(2)
  expect(client.sendPayment).not.toHaveBeenCalled()
  expect(client.rejectPayment).not.toHaveBeenCalled()
})

it('remembers only confirmed bulk results after reopening, scoped to the same wallet', async () => {
  await mount()
  await act(async () => read.resolve([first, second]))
  client.acceptPayment.mockResolvedValueOnce(accepted).mockRejectedValueOnce(failure)
  await click('Accept All')
  expect(toast.error).toHaveBeenCalledWith('Check wallet history for 1 payment. It may already be there.')
  expect(rows()).toHaveLength(1)
  expect(client.acceptPayment.mock.calls[0][0]).toBe(first)
  await act(async () => { live(first); live(second) })
  expect(rows()).toHaveLength(1)
  await act(async () => root.unmount())
  await mount()
  await act(async () => read.resolve([first, second]))
  expect(rows()).toHaveLength(1)
  expect(rows()[0].textContent).toContain('200 sats')
  expect(JSON.stringify(localStorage)).not.toMatch(/fixture-wallet|first|second|AQ==/)
  await act(async () => root.unmount())
  client.getIdentityKey.mockResolvedValue('other-wallet')
  await mount()
  await act(async () => read.resolve([first, second]))
  expect(rows()).toHaveLength(2)
})

it('preserves completed rows in memory if the browser denies storage', async () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
  await mount()
  await act(async () => live(first))
  await click('Accept')
  await act(async () => live(first))
  expect(rows()).toHaveLength(0)
})

it('retains a live arrival between a failed read and a late empty retry, then reconciles after listing', async () => {
  await mount()
  await act(async () => { live(first); read.reject(failure) })
  await click('Try again')
  await act(async () => read.resolve([]))
  expect(rows()).toHaveLength(1)
  await act(async () => { window.dispatchEvent(new Event('online')) })
  await act(async () => read.resolve([first]))
  await act(async () => { window.dispatchEvent(new Event('online')) })
  await act(async () => read.resolve([]))
  expect(rows()).toHaveLength(0)
})

it('reports a stalled read, retries without reattaching, and ignores late data', async () => {
  vi.useFakeTimers()
  await mount()
  const stale = read
  await act(async () => vi.advanceTimersByTime(20_000))
  await click('Try again')
  await act(async () => read.resolve([first]))
  await act(async () => stale.resolve([]))
  expect(rows()).toHaveLength(1)
  expect(client.listenForLivePayments).toHaveBeenCalledTimes(1)
})

it('rejoins a refused room without a second listener', async () => {
  await mount()
  await act(async () => read.resolve([]))
  await act(async () => status({ state: 'live', rooms: [] }))
  await click('Try again')
  await act(async () => read.resolve([first]))
  expect(rows()).toHaveLength(1)
  expect(client.joinRoom).toHaveBeenCalledWith('payment_inbox', 'https://relay.invalid')
  expect(client.listenForLivePayments).toHaveBeenCalledTimes(1)
})

it('shows a distinct transaction when the relay reuses a completed message ID', async () => {
  await mount()
  await act(async () => read.resolve([first]))
  await click('Accept')
  await act(async () => root.unmount())
  await mount()
  const replacement = fixture('first')
  const tx = new Transaction()
  tx.addOutput({ satoshis: 100, lockingScript: LockingScript.fromHex('52') })
  replacement.token.transaction = tx.toAtomicBEEF()
  await act(async () => read.resolve([replacement]))
  expect(rows()).toHaveLength(1)
  await click('Accept')
  expect(client.acceptPayment.mock.calls[1][0]).toBe(replacement)
})

it('explains a return, allows cancellation and never repeats an uncertain return after credit', async () => {
  const original = fixture('return', 5000)
  client.sendPayment.mockRejectedValueOnce(failure)
  await mount()
  await act(async () => read.resolve([original]))
  await click('Return')
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('4,000 sats')
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('No platform fee')
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('1,000 sats before wallet fees')
  expect(document.querySelector('[role=dialog]')?.textContent).not.toContain('103,301')
  expect(client.acceptPayment).not.toHaveBeenCalled()
  await click('Cancel')
  expect(client.sendPayment).not.toHaveBeenCalled()
  await click('Return')
  await click('Return 4,000')
  expect(client.acceptPayment.mock.calls[0][0]).toBe(original)
  expect(client.sendPayment).toHaveBeenCalledWith({ recipient: original.sender, amount: 4000 })
  expect(document.querySelector('[role=alert]')?.textContent).toContain('Check your return')
  expect(document.querySelector('[role=alert]')?.textContent).toContain('Your return may have gone through')
  expect(document.querySelector('[role=alert]')?.textContent).toContain('ask the sender')
  expect(document.querySelector('[role=alert]')?.textContent).not.toMatch(/unconfirmed|pending|mining/i)
  expect(document.querySelector('[role=alert]')?.textContent).toMatch(/wallet history/i)
  await act(async () => live(original))
  expect(rows()).toHaveLength(0)
  expect(client.sendPayment).toHaveBeenCalledTimes(1)
  sessionStorage.clear()
  await act(async () => root.unmount())
  await mount()
  await act(async () => read.resolve([original]))
  expect(document.querySelector('[role=alert]')?.textContent).toMatch(/wallet history/i)
  expect(rows()).toHaveLength(0)
  expect(client.sendPayment).toHaveBeenCalledTimes(1)
  expect(document.body.textContent).not.toContain('No incoming payments')
  expect(button('I checked wallet history').getAttribute('aria-label')).toBe('I checked wallet history for this return')
  await click('I checked wallet history')
  expect(document.body.textContent).toContain('No incoming payments')
  expect(document.querySelector('[role=alert]')).toBeNull()
  expect(client.sendPayment).toHaveBeenCalledTimes(1)
  expect(client.acceptPayment).toHaveBeenCalledTimes(1)
})

it('uses the raw page cursor through unreadable notices and never reports a partial page as empty', async () => {
  client.listIncomingPaymentsPage.mockResolvedValueOnce({ hasMore: true, skipped: 2, payments: [], nextOffset: 2 })
  await mount()
  expect(client.listIncomingPaymentsPage.mock.calls[1][0].offset).toBe(2)
  await act(async () => read.resolve([first]))
  expect(rows()).toHaveLength(1)
  expect(document.querySelector('[role=alert]')?.textContent).toMatch(/couldn’t be read/)
  await click('Try again')
  await act(async () => read.resolve([]))
  expect(document.querySelector('[role=alert]')).toBeNull()
})

it('aborts superseded reads without retrying payments', async () => {
  await mount()
  const { signal } = client.listIncomingPaymentsPage.mock.calls[0][0]
  await act(async () => { window.dispatchEvent(new Event('online')) })
  expect(signal.aborted).toBe(true)
  expect(client.acceptPayment).not.toHaveBeenCalled()
})

it('keeps each confirmed transaction hidden even if a reused ID later replays its first notice', async () => {
  await mount()
  await act(async () => read.resolve([first]))
  await click('Accept')
  const replacement = fixture('first', 200)
  await act(async () => live(replacement))
  expect(rows()).toHaveLength(1)
  await click('Accept')
  await act(async () => root.unmount())
  await mount()
  await act(async () => read.resolve([first]))
  expect(rows()).toHaveLength(0)
  expect(client.acceptPayment).toHaveBeenCalledTimes(2)
})

it('polls only visible tabs and does not reauthorize or send when a tab resumes', async () => {
  vi.useFakeTimers()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  await mount()
  await act(async () => read.resolve([first]))
  await act(async () => { await vi.advanceTimersByTimeAsync(61_000) })
  expect(client.listIncomingPaymentsPage).toHaveBeenCalledTimes(1)
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await act(async () => read.resolve([first]))
  await act(async () => { await vi.advanceTimersByTimeAsync(61_000) })
  expect(client.listIncomingPaymentsPage).toHaveBeenCalledTimes(3)
  await act(async () => read.resolve([first, second]))
  expect(rows()).toHaveLength(2)
  expect(client.getIdentityKey).toHaveBeenCalledTimes(1)
  expect(client.sendPayment).not.toHaveBeenCalled()
  expect(client.acceptPayment).not.toHaveBeenCalled()
})

it('keeps earlier rows if a later page fails, and recovers from the beginning on retry', async () => {
  await mount()
  await act(async () => read.resolve([first]))
  client.listIncomingPaymentsPage.mockResolvedValueOnce({ hasMore: true, payments: [second], nextOffset: 1 })
  await act(async () => { window.dispatchEvent(new Event('online')) })
  await act(async () => read.reject(failure))
  expect(rows()).toHaveLength(1)
  expect(rows()[0].textContent).toContain('100 sats')
  await click('Try again')
  expect(client.listIncomingPaymentsPage.mock.lastCall?.[0].offset).toBe(0)
  await act(async () => read.resolve([first, second]))
  expect(rows()).toHaveLength(2)
})

function refreshed(payment: IncomingPayment, messageId = 'proof-update'): IncomingPayment {
  const tx = Transaction.fromAtomicBEEF(payment.token.transaction)
  tx.merklePath = MerklePath.fromCoinbaseTxidAndHeight(tx.id('hex'), 42001)
  const transaction = tx.toAtomicBEEF()
  expect(transaction).not.toEqual(payment.token.transaction)
  expect(Transaction.fromAtomicBEEF(transaction).id('hex')).toBe(tx.id('hex'))
  return { ...payment, messageId, token: { ...payment.token, transaction } }
}

it('keeps a confirmed output closed through proof refresh, reload and a different delivery ID', async () => {
  const proof = refreshed(first)
  await mount()
  await act(async () => read.resolve([first]))
  await click('Accept')
  await act(async () => live(proof))
  expect(rows()).toHaveLength(0)
  await act(async () => root.unmount())
  await mount()
  await act(async () => read.resolve([proof]))
  expect(rows()).toHaveLength(0)
  expect(client.acceptPayment).toHaveBeenCalledOnce()
  expect(client.sendPayment).not.toHaveBeenCalled()
  expect(JSON.stringify(localStorage)).not.toContain(Transaction.fromAtomicBEEF(first.token.transaction).id('hex'))
})

it.each(['listing', 'live', 'same ID'])('uses one fresh SDK object for an uncredited output after a %s update', async route => {
  const proof = refreshed(first, route === 'same ID' ? first.messageId : undefined)
  await mount()
  if (route === 'listing') {
    await act(async () => read.resolve([first, proof]))
  } else {
    await act(async () => { live(first); live(proof) })
    await act(async () => read.resolve([first]))
  }
  expect(rows()).toHaveLength(1)
  expect(client.acceptPayment).not.toHaveBeenCalled()
  await click('Accept')
  expect(client.acceptPayment).toHaveBeenCalledOnce()
  expect(client.acceptPayment.mock.calls[0][0]).toBe(proof)
  expect(rows()).toHaveLength(0)
})

it.each([true, false])('updates the row while credit is pending, then respects confirmation = %s', async confirmed => {
  const proof = refreshed(first)
  const pending = Promise.withResolvers<unknown>()
  client.acceptPayment.mockReturnValueOnce(pending.promise)
  await mount()
  await act(async () => read.resolve([first]))
  await click('Accept')
  await act(async () => live(proof))
  await act(async () => confirmed ? pending.resolve(accepted) : pending.reject(failure))
  expect(rows()).toHaveLength(confirmed ? 0 : 1)
  expect(client.acceptPayment).toHaveBeenCalledOnce()
  if (!confirmed) {
    await click('Accept')
    expect(client.acceptPayment.mock.calls[1][0]).toBe(proof)
  }
  expect(rows()).toHaveLength(0)
  expect(client.sendPayment).not.toHaveBeenCalled()
})

it('isolates the same transaction by network, authenticated sender and output index', async () => {
  const tx = Transaction.fromAtomicBEEF(first.token.transaction)
  tx.addOutput({ satoshis: 100, lockingScript: LockingScript.fromHex('51') })
  const token = { ...first.token, transaction: tx.toAtomicBEEF() }
  const payment = { ...first, token }
  await mount()
  await act(async () => read.resolve([payment]))
  await click('Accept')
  await act(async () => live({ ...payment, messageId: 'different-output', token: { ...token, outputIndex: 1 } }))
  await act(async () => live({ ...payment, messageId: 'different-sender', sender: '03' + '22'.repeat(32) }))
  expect(rows()).toHaveLength(2)
  await act(async () => root.unmount())
  client.receiptNetwork.mockResolvedValue('ttn')
  await mount()
  await act(async () => read.resolve([payment]))
  expect(rows()).toHaveLength(1)
  expect(client.acceptPayment).toHaveBeenCalledOnce()
})

it('honors exact older receipts without suppressing a different output', async () => {
  const hash = (parts: unknown[]) => Utils.toHex(Hash.sha256(JSON.stringify(parts)))
  const key = 'peerpay:completed:v1:' + hash(['https://relay.invalid', 'fixture-wallet'])
  const receipt = hash([first.sender, 0, Utils.toHex(Hash.sha256(first.token.transaction))])
  localStorage.setItem(key, JSON.stringify([receipt]))
  await mount()
  await act(async () => read.resolve([first, second]))
  expect(rows()).toHaveLength(1)
  expect(rows()[0].textContent).toContain('200 sats')
  expect(localStorage.getItem(key)).toBe(JSON.stringify([receipt]))
})

it('suppresses another delivery ID for the same completed transaction and output', async () => {
  await mount()
  await act(async () => read.resolve([first]))
  await click('Accept')
  await act(async () => live({ ...first, messageId: 'redelivery' }))
  expect(rows()).toHaveLength(0)
  expect(client.acceptPayment).toHaveBeenCalledTimes(1)
})

it('offers one acceptance for simultaneous duplicate deliveries of a single output', async () => {
  await mount()
  await act(async () => read.resolve([first, { ...first, messageId: 'other' }]))
  await act(async () => live({ ...first, messageId: 'third' }))
  expect(rows()).toHaveLength(1)
  await click('Accept')
  expect(client.acceptPayment).toHaveBeenCalledTimes(1)
  expect(rows()).toHaveLength(0)
})

it('explains a network mismatch before caching the identity and lets the user switch wallets', async () => {
  client.receiptNetwork.mockRejectedValueOnce(new WalletNetworkError('Switch to your Terra test wallet and reconnect.'))
  await mount()
  expect(document.querySelector('[role=status]')?.textContent).toContain('Switch to your Terra test wallet')
  expect(client.init).not.toHaveBeenCalled()
  expect(client.initializeConnection).not.toHaveBeenCalled()
  expect(client.listIncomingPaymentsPage).not.toHaveBeenCalled()
  await click('Connect wallet')
  await act(async () => read.resolve([first]))
  expect(rows()).toHaveLength(1)
  expect(client.receiptNetwork).toHaveBeenCalledTimes(2)
  expect(client.init).toHaveBeenCalledOnce()
  expect(client.acceptPayment).not.toHaveBeenCalled()
})

it('leaves an offline launch to the user, including after reconnection and tab restore', async () => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  localStorage.setItem('peerpay:return-unconfirmed:v1', 'existing')
  await mount()
  expect(document.querySelector('[role=status]')?.textContent).toMatch(/offline/i)
  expect(document.body.textContent).toContain('Your return may have gone through')
  expect(document.body.textContent).not.toContain('No incoming payments')
  online.mockReturnValue(true)
  await act(async () => {
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  })
  expect(document.querySelector('[role=status]')?.textContent).toContain('allow PeerPay')
  expect(client.receiptNetwork).not.toHaveBeenCalled()
  expect(client.init).not.toHaveBeenCalled()
  expect(reportTelemetryEvent).not.toHaveBeenCalled()
  await click('Connect wallet')
  await act(async () => read.resolve([first]))
  expect(rows()).toHaveLength(1)
  expect(client.init).toHaveBeenCalledOnce()
  expect(client.sendPayment).not.toHaveBeenCalled()
  expect(localStorage.getItem('peerpay:return-unconfirmed:v1')).toBe('existing')
})

it('allows an explicit connection even if the browser offline hint is wrong', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  await mount()
  expect(client.receiptNetwork).not.toHaveBeenCalled()
  await click('Connect wallet')
  await act(async () => read.resolve([first]))
  expect(client.init).toHaveBeenCalledOnce()
  expect(rows()).toHaveLength(1)
})

it('distinguishes an unanswered wallet prompt from a failed inbox read', async () => {
  vi.useFakeTimers()
  const access = Promise.withResolvers<void>()
  client.init.mockReturnValueOnce(access.promise)
  await mount()
  await act(async () => vi.advanceTimersByTime(20_000))
  expect(document.querySelector('[role=status]')?.textContent).toContain('Check for a request')
  expect(reportTelemetryEvent).toHaveBeenCalledWith('payments.wallet_connection_failed', {
    surface: 'inbox', severity: 'warn', context: { stage: 'identity', timedOut: true }
  })
  await act(async () => access.resolve())
  expect(client.listIncomingPaymentsPage).not.toHaveBeenCalled()
  expect(client.initializeConnection).not.toHaveBeenCalled()
})

it.each(['init', 'getIdentityKey', 'receiptNetwork'] as const)('waits for explicit reconnect after a wallet %s failure', async method => {
  vi.useFakeTimers()
  client[method].mockRejectedValueOnce(new Error('private wallet detail'))
  await mount()
  expect(document.body.textContent).toContain('Open and unlock your wallet')
  expect(document.body.textContent).not.toMatch(/No incoming payments|private wallet detail|Try again/)
  expect(reportTelemetryEvent).toHaveBeenCalledWith('payments.wallet_connection_failed', {
    surface: 'inbox', severity: 'warn', context: { stage: method === 'receiptNetwork' ? 'network' : 'identity', timedOut: false }
  })
  await act(async () => {
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(65_000)
  })
  await act(async () => root.unmount())
  sessionStorage.clear()
  await mount()
  expect(client.init).toHaveBeenCalledTimes(method === 'receiptNetwork' ? 0 : 1)
  expect(client.listIncomingPaymentsPage).not.toHaveBeenCalled()
  expect(client.initializeConnection).not.toHaveBeenCalled()
  await act(async () => {
    const connect = button('Connect wallet')
    connect.click()
    connect.click()
  })
  await act(async () => read.resolve([first]))
  expect(client.init).toHaveBeenCalledTimes(method === 'receiptNetwork' ? 1 : 2)
  expect(client.listIncomingPaymentsPage).toHaveBeenCalledOnce()
  expect(client.listenForLivePayments).toHaveBeenCalledOnce()
  expect(rows()).toHaveLength(1)
  expect(client.acceptPayment).not.toHaveBeenCalled()
  expect(client.sendPayment).not.toHaveBeenCalled()
  expect(localStorage.getItem('peerpay:connect-manually:v1')).toBeNull()
})

it('does not interrupt an in-progress identity request when a tab resumes', async () => {
  const identity = Promise.withResolvers<string>()
  client.getIdentityKey.mockReturnValueOnce(identity.promise)
  await mount()
  await act(async () => { window.dispatchEvent(new Event('online')) })
  expect(client.init).toHaveBeenCalledOnce()
  expect(client.getIdentityKey).toHaveBeenCalledOnce()
  await act(async () => identity.resolve('fixture-wallet'))
  await act(async () => read.resolve([]))
  expect(document.body.textContent).toContain('No incoming payments')
})

it('keeps 1,999 sats available for acceptance and only returns 1,000 from 2,000 after credit', async () => {
  await mount()
  await act(async () => read.resolve([fixture('tiny', 1999), fixture('minimum', 2000)]))
  expect(button('Return').disabled).toBe(true)
  await click('Accept')
  expect(client.sendPayment).not.toHaveBeenCalled()
  await click('Return')
  await click('Return 1,000')
  expect(client.acceptPayment).toHaveBeenCalledTimes(2)
  expect(client.sendPayment).toHaveBeenCalledWith({ recipient: first.sender, amount: 1000 })
  expect(toast.info).toHaveBeenCalledWith('Payment accepted. Return submitted. Ask the sender if it arrived.')
  expect(localStorage.getItem('peerpay:return-unconfirmed:v1')).toBeNull()
})

it('does not credit or return when the interruption marker cannot be persisted', async () => {
  await mount()
  await act(async () => read.resolve([fixture('minimum', 2000)]))
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
  await click('Return')
  await click('Return 1,000')
  expect(client.acceptPayment).not.toHaveBeenCalled()
  expect(client.sendPayment).not.toHaveBeenCalled()
  expect(rows()).toHaveLength(1)
})

it('shows progress for the selected output alone when the relay reuses a message ID', async () => {
  const pending = Promise.withResolvers<unknown>()
  client.acceptPayment.mockReturnValueOnce(pending.promise)
  const other = fixture(first.messageId, 5000)
  await mount()
  await act(async () => read.resolve([first, other]))
  await click('Accept')
  expect(rows().map(row => row.getAttribute('aria-busy'))).toEqual(['true', 'false'])
  expect(rows()[0].querySelector('[role=progressbar]')?.getAttribute('aria-label')).toBe('Accepting payment')
  await act(async () => pending.resolve(accepted))
  expect(rows()).toHaveLength(1)
  expect(rows()[0].textContent).toContain('5,000 sats')
  expect(client.acceptPayment.mock.calls[0][0]).toBe(first)
})

it('does not keep an old return approval available after an incoming payment changes', async () => {
  const original = fixture('reused', 5000)
  const next = fixture('reused', 6000)
  await mount()
  await act(async () => read.resolve([original]))
  await click('Return')
  expect(button('Return 4,000')).toBeTruthy()
  await act(async () => { window.dispatchEvent(new Event('online')) })
  await act(async () => read.resolve([next]))
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect(document.activeElement?.textContent).toBe('Incoming Payments')
  expect(client.acceptPayment).not.toHaveBeenCalled()
  expect(client.sendPayment).not.toHaveBeenCalled()
  await click('Return')
  await click('Return 5,000')
  expect(client.acceptPayment).toHaveBeenCalledOnce()
  expect(client.acceptPayment.mock.calls[0][0]).toBe(next)
  expect(client.sendPayment).toHaveBeenCalledWith({ recipient: next.sender, amount: 5000 })
})

it('uses the latest proof for the same reviewed output without accepting on refresh', async () => {
  const original = fixture('original', 5000)
  const proof = refreshed(original)
  await mount()
  await act(async () => read.resolve([original]))
  await click('Return')
  await act(async () => live(proof))
  expect(client.acceptPayment).not.toHaveBeenCalled()
  expect(client.sendPayment).not.toHaveBeenCalled()
  await click('Return 4,000')
  expect(client.acceptPayment).toHaveBeenCalledOnce()
  expect(client.acceptPayment.mock.calls[0][0]).toBe(proof)
  expect(client.sendPayment).toHaveBeenCalledOnce()
})
