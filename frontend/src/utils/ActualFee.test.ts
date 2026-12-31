import { afterEach, expect, it, vi } from 'vitest'
import { LockingScript, Transaction, WalletClient } from '@bsv/sdk'
import { MessageBoxClient } from '@bsv/message-box-client'
import { installWalletSession } from './walletSession.fixture'

vi.mock('./constants', () => ({ default: { messageboxURL: 'https://fixture.invalid' } }))
let restoreSession: (() => void) | undefined
afterEach(() => {
  restoreSession?.()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.resetModules()
})

// Exercise actual wallet requests. Refuse the unsigned proposals before any
// signing, network call or transfer, including the hosted Go contribution.
const hosted = 'https://peerpay.metanet.app'
const cars = 'https://frontend.f1dc9a42ebab03915c809881f75d7e09.projects.babbage.systems'
const recipient = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const relay = 'https://fixture.invalid'
const refused = { name: 'PeerPaySettlementError', stage: 'wallet-create', walletCode: 'WERR_UNAUTHORIZED' }

async function fixture(url: string, origin = new URL(url).origin) {
  restoreSession?.()
  restoreSession = installWalletSession(() => ({ identityKey: recipient, network: 'mainnet' })).restore
  vi.stubGlobal('location', new URL(url))
  vi.stubGlobal('origin', origin)
  const { peerPayClient, sendPayment } = await import('./peerPayClient')
  const { rejectIncomingPayment } = await import('./paymentCompatibility')
  const { subtotal, platformCharge } = await import('./paymentCosts')
  const tx = new Transaction()
  tx.addOutput({ satoshis: 5000, lockingScript: LockingScript.fromHex('51') })
  const payment = {
    messageId: 'notice', sender: recipient,
    token: { amount: 5000, transaction: tx.toAtomicBEEF(), customInstructions: { derivationPrefix: 'AQ==', derivationSuffix: 'Ag==' } }
  }
  vi.spyOn(WalletClient.prototype, 'getNetwork').mockResolvedValue({ network: 'mainnet' })
  vi.spyOn(WalletClient.prototype, 'createHmac').mockResolvedValue({ hmac: Array(32).fill(4) })
  vi.spyOn(WalletClient.prototype, 'getPublicKey').mockResolvedValue({ publicKey: recipient })
  const create = vi.spyOn(WalletClient.prototype, 'createAction').mockRejectedValue({ code: 'WERR_UNAUTHORIZED' })
  const resolve = vi.spyOn(MessageBoxClient.prototype, 'resolveHostForRecipient').mockResolvedValue(relay)
  const credit = vi.spyOn(peerPayClient, 'acceptPayment').mockResolvedValue({ paymentResult: { accepted: true } })
  const normal = () => sendPayment({ recipient, amount: 5000 })
  const returning = () => rejectIncomingPayment(payment)
  const proposals = () => create.mock.calls.map(([args]) => args.outputs?.map(output => output.satoshis))
  return { create, credit, resolve, normal, returning, payment, proposals, peerPayClient, subtotal, platformCharge }
}

it.each([
  [hosted + '/?foo=1', true],
  [hosted + ':443/', true],
  [hosted + './', false],
  [cars + '/', true],
  ['http://localhost:5173', false],
  ['https://my-starter.example', false],
  ['http://peerpay.metanet.app', false],
  [hosted + ':444/', false],
  [hosted + '.example', false],
  ['https://sub.peerpay.metanet.app', false],
  ['https://peerpay.metanet.app@another.example', false],
  ['https://peerpay.babbage.systems', false],
  [cars + '.example', false],
  ['blob:' + hosted + '/fixture', false]
] as const)('matches the displayed subtotal to each unsigned proposal on %s', async (url, hostedSend) => {
  const { create, normal, proposals, subtotal, platformCharge } = await fixture(url)
  expect(platformCharge).toBe(hostedSend ? 103_301 : 0)
  await expect(normal()).rejects.toMatchObject(refused)
  expect(proposals()).toEqual(hostedSend ? [[5000, 103_301]] : [[5000]])
  const { outputs, options } = create.mock.calls[0][0]
  expect(options?.signAndProcess).toBe(false)
  expect(outputs?.reduce((sum, output) => sum + output.satoshis, 0)).toBe(subtotal(5000))
})

it.each([hosted, cars, 'https://my-starter.example'])('credits once and proposes a return without a fee output on %s', async url => {
  const { credit, resolve, returning, payment, proposals } = await fixture(url)
  await expect(returning()).rejects.toMatchObject(refused)
  expect(credit).toHaveBeenCalledOnce()
  expect(credit.mock.calls[0][0]).toBe(payment)
  expect(resolve).toHaveBeenCalledWith(payment.sender)
  expect(proposals()).toEqual([[4000]])
})

it('keeps overlapping sends, returns and the plain inbox free of each other’s charges', async () => {
  const { normal, returning, proposals, peerPayClient } = await fixture(hosted)
  const results = await Promise.allSettled([normal(), returning()])
  expect(results.every(result => result.status === 'rejected')).toBe(true)
  expect(proposals()).toHaveLength(2)
  expect(proposals()).toContainEqual([5000, 103_301])
  expect(proposals()).toContainEqual([4000])
  await expect(peerPayClient.createPaymentToken({ recipient, amount: 6000 })).rejects.toMatchObject(refused)
  expect(proposals().at(-1)).toEqual([6000])
  await expect(normal()).rejects.toMatchObject(refused)
  expect(proposals().at(-1)).toEqual([5000, 103_301])
})

it('passes the hosted message once to the shared transport without a second relay payment', async () => {
  const { normal, peerPayClient, payment, create } = await fixture(hosted)
  const { CompatiblePeerPayClient } = await import('./CompatiblePeerPayClient')
  const token = vi.spyOn(CompatiblePeerPayClient.prototype, 'createPaymentToken').mockResolvedValue(payment.token)
  const shared = vi.spyOn(MessageBoxClient.prototype, 'sendLiveMessage').mockRejectedValue(new Error('connection lost'))
  await expect(normal()).rejects.toThrow('connection lost')
  expect(token).toHaveBeenCalledOnce()
  expect(shared).toHaveBeenCalledOnce()
  expect(shared).toHaveBeenCalledWith(expect.objectContaining({ recipient, maximumPayment: 0 }), relay)
  expect(shared.mock.contexts[0]).toBe(peerPayClient)
  expect(create).not.toHaveBeenCalled()
})

it('leaves even an official URL free of platform outputs in an opaque context', async () => {
  const { normal, proposals, subtotal } = await fixture(hosted, 'null')
  await expect(normal()).rejects.toMatchObject(refused)
  expect(proposals()).toEqual([[5000]])
  expect(subtotal(5000)).toBe(5000)
})

it('does not load the hosted sender for a clone, inbox or return', async () => {
  const load = vi.fn(() => { throw new Error('unavailable') })
  vi.doMock('./hostedSender', load)
  try {
    const clone = await fixture('http://localhost:5173')
    await expect(clone.normal()).rejects.toMatchObject(refused)
    expect(clone.proposals()).toEqual([[5000]])
    vi.restoreAllMocks()
    vi.resetModules()
    const official = await fixture(hosted)
    await expect(official.returning()).rejects.toMatchObject(refused)
    expect(load).not.toHaveBeenCalled()
    await expect(official.normal()).rejects.toBeInstanceOf((await import('./paymentReview')).SendUnavailable)
    expect(load).toHaveBeenCalledOnce()
    expect(official.proposals()).toEqual([[4000]])
  } finally {
    vi.doUnmock('./hostedSender')
  }
})
