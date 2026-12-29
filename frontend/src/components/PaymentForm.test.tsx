// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import PaymentForm from './PaymentForm'
import * as costs from '../utils/paymentCosts'
import { SendUnavailable } from '../utils/paymentReview'

const send = vi.hoisted(() => vi.fn())
vi.mock('../utils/peerPayClient', () => ({ sendPayment: send }))
vi.mock('../utils/telemetry', () => ({ reportTelemetryEvent: vi.fn(), reportTelemetryError: vi.fn(), amountBand: vi.fn() }))
vi.mock('../utils/sfx', () => ({ playSfx: vi.fn() }))
vi.mock('./ContactModal', () => ({ default: () => null }))
vi.mock('react-toastify', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@bsv/identity-react', () => ({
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
  expect(document.body.textContent).toContain('Your total was 5,000 sats before wallet fees')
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
  expect(alert?.textContent).toMatch(/wallet history/i)
  expect(alert?.textContent).toContain('5,000 sats')
  expect(alert?.textContent).toContain('Example Person')
  expect(button('Send Payment')).toBeUndefined()
  expect(JSON.stringify(sessionStorage)).not.toMatch(/Example Person|5000|11111111/)
  await act(async () => root.unmount())
  await mount()
  expect(document.querySelector('[role=alert]')?.textContent).toMatch(/wallet history/i)
  expect(button('Send Payment')).toBeUndefined()
  await act(async () => button('I checked wallet history')!.click())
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
  expect(document.querySelector('[role=alert]')?.textContent).toContain(reason)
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
  expect(document.body.textContent).toContain('Your total was 108,301 sats before wallet fees')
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
