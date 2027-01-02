// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import PaymentForm from './PaymentForm'
import RecentlySentList from './RecentlySentList'
import * as costs from '../utils/paymentCosts'
import { InboxUnavailable, pendingReview, SendUnavailable } from '../utils/paymentReview'

const send = vi.hoisted(() => vi.fn())
vi.mock('../utils/peerPayClient', () => ({ sendPayment: send }))
vi.mock('../utils/telemetry', () => ({ reportTelemetryEvent: vi.fn(), reportTelemetryError: vi.fn(), amountBand: vi.fn() }))
vi.mock('../utils/sfx', () => ({ playSfx: vi.fn() }))
vi.mock('./ContactModal', () => ({ default: () => null }))
vi.mock('react-toastify', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@bsv/identity-react', () => ({
  IdentityCard: () => 'Example Person',
  IdentitySearchField: ({ onIdentitySelected }: { onIdentitySelected: (value: unknown) => void }) => (
    <button type='button' onClick={() => onIdentitySelected({ identityKey: '02' + '11'.repeat(32), name: 'Example Person' })}>
      Choose
    </button>
  )
}))

let root: Root
const onSend = vi.fn()
const button = (name: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent === name)
async function mount() {
  root = createRoot(document.body.appendChild(document.createElement('main')))
  await act(async () => root.render(<PaymentForm onSend={onSend} />))
}
async function prepare() {
  await act(async () => button('Choose')!.click())
  await act(async () => {
    const input = document.querySelector('input')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '5000')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  sessionStorage.clear()
  localStorage.clear()
  await mount()
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

it('sends once even if the form is submitted twice before React repaints', async () => {
  const receipt = Promise.withResolvers<void>()
  send.mockReturnValue(receipt.promise)
  await prepare()
  const cost = document.querySelector('#payment-cost')!.textContent
  expect(cost).not.toMatch(/platform|103,301/i)
  expect(cost).toContain('Total 5,000 sats before wallet fees')
  expect(send).not.toHaveBeenCalled()
  await act(async () => {
    const form = document.querySelector('form')!
    form.requestSubmit()
    form.requestSubmit()
  })
  expect(send).toHaveBeenCalledTimes(1)
  await act(async () => receipt.resolve())
  expect(onSend).toHaveBeenCalledOnce()
  expect(document.body.textContent).toMatch(/recipient.*accept/i)
  expect(document.body.textContent).toContain('Total 5,000 sats before wallet fees')
  await act(async () => root.unmount())
  await mount()
  expect(button('Send Payment')).toBeDefined()
})

it.each([
  new Error('Connection lost after signing'),
  new Error('Cancelled'),
  { name: 'PeerPaySettlementError', stage: 'wallet-sign', code: 'brc29.build_failed', walletCode: 'WERR_UNAUTHORIZED' }
])('keeps unknown send outcomes visible until a wallet check, even after reloading', async error => {
  send.mockRejectedValueOnce(error)
  await prepare()
  await act(async () => button('Send Payment')!.click())
  const alert = document.querySelector('[role=alert]')
  expect(alert?.textContent).toContain('Check before sending again')
  expect(alert?.textContent).toContain('ask the recipient')
  expect(alert?.textContent).not.toMatch(/unconfirmed|pending|mining|block confirmation/i)
  expect(alert?.textContent).toMatch(/wallet history/i)
  expect(alert?.textContent).toContain('5,000 sats')
  expect(alert?.textContent).toContain('Example Person')
  expect(button('Send Payment')).toBeUndefined()
  expect(localStorage.getItem('peerpay:send-unconfirmed:v1')).toMatch(/^\d+(-\d+){3}$/)
  expect(localStorage.length).toBe(1)
  sessionStorage.clear()
  await act(async () => root.unmount())
  await mount()
  expect(document.querySelector('[role=alert]')?.textContent).toMatch(/wallet history/i)
  expect(button('Send Payment')).toBeUndefined()
  expect(button('I checked wallet history for this payment')?.disabled).toBe(false)
  await act(async () => button('I checked wallet history for this payment')!.click())
  expect(button('Choose')).toBeDefined()
  expect(document.querySelector('input')!.value).toBe('')
  expect(send).toHaveBeenCalledOnce()
  expect(onSend).not.toHaveBeenCalled()
})

it.each([
  ['WERR_UNAUTHORIZED', 'not approved'],
  ['WERR_INSUFFICIENT_FUNDS', 'enough funds']
])('distinguishes a verified refusal during wallet creation (%s)', async (walletCode, reason) => {
  send.mockRejectedValueOnce({ name: 'PeerPaySettlementError', code: 'brc29.build_failed', stage: 'wallet-create', walletCode })
  await prepare()
  await act(async () => button('Send Payment')!.click())
  const alert = document.querySelector('[role=alert]')
  expect(alert?.textContent).toContain(reason)
  expect(document.activeElement).toBe(alert)
  expect(localStorage.getItem('peerpay:send-unconfirmed:v1')).toBeNull()
  expect(button('Send Payment')?.disabled).toBe(false)
  expect(onSend).not.toHaveBeenCalled()
  expect(send).toHaveBeenCalledOnce()
})

it('itemizes the hosted fee and shows the same total before and after approval', async () => {
  vi.spyOn(costs, 'platformCharge', 'get').mockReturnValue(103_301)
  vi.spyOn(costs, 'subtotal').mockImplementation(amount => amount + costs.platformCharge)
  send.mockResolvedValueOnce(undefined)
  await prepare()
  const cost = document.querySelector('#payment-cost')!.textContent
  expect(cost).toContain('Metanet platform fee · 103,301 sats')
  expect(cost).toContain('Total 108,301 sats before wallet fees')
  expect(button('Send Payment')?.getAttribute('aria-describedby')).toBe('payment-cost')
  await act(async () => button('Send Payment')!.click())
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ amount: 5000 }))
  expect(document.activeElement?.textContent).toBe('Payment submitted')
  expect(document.querySelector('[role=status]')?.textContent).toContain('recipient can accept')
  expect(document.querySelector('[role=status]')?.textContent).toContain('Incoming Payments')
  expect(document.querySelector('[data-testid="ScheduleIcon"]')).toBeNull()
  expect(document.body.textContent).toContain('Total 108,301 sats before wallet fees')
  expect(document.body.textContent).toContain('Ask them to confirm it arrived')
  expect(document.querySelector('details')?.textContent).toContain('don’t pay again')
  expect(button('Send Payment')).toBeUndefined()
  await act(async () => button('Done')!.click())
  expect(document.querySelector('input')!.value).toBe('')
  expect(send).toHaveBeenCalledOnce()
  await act(async () => root.render(<RecentlySentList payments={[
    { amount: 5000, recipient: 'fixture', timestamp: Date.now(), id: '1' }
  ]} />))
  const row = document.querySelector('li')!.textContent
  expect(row).toContain('Submitted')
  expect(row).toContain('Ask the recipient if it arrived')
  expect(row).not.toMatch(/unconfirmed|pending|delivered|received|mining/i)
  expect(row).toContain('For recipient · 5,000 sats')
  expect(row).toContain('Metanet platform fee · 103,301 sats')
  expect(row).toContain('Total 108,301 sats before wallet fees')
})

it('keeps a blocked draft editable without implying the wallet was charged', async () => {
  send.mockRejectedValueOnce(new InboxUnavailable())
  await prepare()
  await act(async () => button('Send Payment')!.click())
  expect(document.activeElement).toBe(document.querySelector('[role=alert]'))
  expect(document.activeElement?.textContent).toMatch(/nothing sent.*extra fee/i)
  expect(button('Send Payment')?.disabled).toBe(false)
  expect(document.querySelector('input')!.value).toBe('5000')
  expect(pendingReview('send').read()).toBeNull()
  await act(async () => button('Change')!.click())
  expect(document.querySelector('[role=alert]')).toBeNull()
  expect(send).toHaveBeenCalledOnce()
  expect(onSend).not.toHaveBeenCalled()
})

it('distinguishes a failed hosted module load from an uncertain payment', async () => {
  send.mockRejectedValueOnce(new SendUnavailable())
  await prepare()
  await act(async () => button('Send Payment')!.click())
  expect(document.querySelector('[role=alert]')?.textContent).toContain('No payment was sent')
  expect(button('Send Payment')?.disabled).toBe(false)
  expect(sessionStorage.length).toBe(0)
  expect(onSend).not.toHaveBeenCalled()
})

it('writes a durable marker before a wallet call and rejects a stale tab until a review', async () => {
  const receipt = Promise.withResolvers<void>()
  send.mockReturnValueOnce(receipt.promise)
  await prepare()
  await act(async () => button('Send Payment')!.click())
  const review = pendingReview('send')
  const old = review.read()!
  expect(old).toBeTruthy()
  await act(async () => root.unmount())
  sessionStorage.clear()
  await mount()
  await act(async () => button('I checked wallet history for this payment')!.click())
  expect(review.read()).toBeNull()
  await prepare()
  const newer = review.begin().marker
  await act(async () => button('Send Payment')!.click())
  expect(button('I checked wallet history for this payment')).toBeDefined()
  expect(send).toHaveBeenCalledOnce()
  await act(async () => receipt.resolve())
  expect(review.read()).toBe(newer)
  expect(review.read()).not.toBe(old)
})

it('migrates a previous tab-only review without reopening a payment', async () => {
  await act(async () => root.unmount())
  sessionStorage.setItem('peerpay:send-unconfirmed:v1', '1')
  await mount()
  expect(button('I checked wallet history for this payment')).toBeDefined()
  expect(localStorage.getItem('peerpay:send-unconfirmed:v1')).toBe('1')
  expect(sessionStorage.length).toBe(0)
  expect(send).not.toHaveBeenCalled()
})

it('stops before contacting the wallet when interrupted sends cannot be flagged', async () => {
  await prepare()
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage full') })
  await act(async () => button('Send Payment')!.click())
  expect(document.querySelector('[role=alert]')?.textContent).toContain('Nothing sent')
  expect(send).not.toHaveBeenCalled()
})

it('keeps an unsent draft separate from an interrupted payment in another tab', async () => {
  await prepare()
  const review = pendingReview('send')
  const old = review.begin().marker
  expect(old).toBeTruthy()
  await act(async () => button('Send Payment')!.click())
  const warning = document.querySelector('[role=alert]')!
  expect(warning.textContent).not.toContain('Example Person')
  expect(warning.textContent).not.toContain('5,000')
  expect(warning.textContent).toContain('No new payment was sent')
  expect(warning.textContent).toContain('earlier payment')
  expect(document.activeElement).toBe(warning)
  expect(review.read()).toBe(old)
  expect(button('Send Payment')).toBeUndefined()
  expect(send).not.toHaveBeenCalled()
  expect(onSend).not.toHaveBeenCalled()
  // A different tab replaced this warning before the user finished checking.
  review.clear(old!)
  const newer = review.begin().marker
  await act(async () => button('I checked wallet history for this payment')!.focus())
  await act(async () => button('I checked wallet history for this payment')!.click())
  expect(review.read()).toBe(newer)
  expect(document.activeElement).toBe(document.querySelector('[role=alert]'))
  expect(document.body.textContent).toContain('Check before sending again')
  expect(document.body.textContent).not.toContain('No new payment was sent')
  expect(button('Send Payment')).toBeUndefined()
  await act(async () => button('I checked wallet history for this payment')!.click())
  expect(review.read()).toBeNull()
  expect(button('Choose')).toBeDefined()
  expect(document.querySelector('input')!.value).toBe('')
  expect(send).not.toHaveBeenCalled()
})
