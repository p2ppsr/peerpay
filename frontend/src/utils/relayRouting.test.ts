import { afterEach, expect, it, vi } from 'vitest'
import { PeerPayClient, type IncomingPayment } from '@bsv/message-box-client'
import { WalletClient } from '@bsv/sdk'
import { installWalletSession } from './walletSession.fixture'

// Public TTN block 44,000. An ordinary testnet wallet reports the same network string.
const header = '0000002022e7010e6884c1403a5e0bda1e51bc7159f88b1ae87a880d66fd1d6700000000' +
  '1000c5014d7c50c7a23c3210fedc2de592052ff4bbf93e14504966b9321ae2378253146bffff001d86d70c05'
const production = 'https://messagebox.babbage.systems'
const staging = 'https://staging-messagebox.babbage.systems'
const payment = { recipient: '02' + '11'.repeat(32), amount: 100 }
// Routing tests stop at the SDK boundary without creating a spendable output.
const notice: IncomingPayment = {
  messageId: 'fixture', sender: payment.recipient,
  token: { amount: 100, transaction: [0], customInstructions: { derivationPrefix: 'AQ==', derivationSuffix: 'Ag==' } }
}

let restoreSession: (() => void) | undefined
afterEach(() => {
  restoreSession?.()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.resetModules()
})

async function fixture(host: string, network: 'testnet' | 'mainnet') {
  restoreSession = installWalletSession(() => ({ identityKey: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', network })).restore
  const location = new URL('https://' + host)
  vi.stubGlobal('location', location)
  vi.stubGlobal('window', { location })
  vi.stubGlobal('origin', location.origin)
  const key = vi.spyOn(WalletClient.prototype, 'getPublicKey')
    .mockResolvedValue({ publicKey: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' })
  const getNetwork = vi.spyOn(WalletClient.prototype, 'getNetwork').mockResolvedValue({ network })
  const checkpoint = vi.spyOn(WalletClient.prototype, 'getHeaderForHeight').mockResolvedValue({ header })
  const send = vi.spyOn(PeerPayClient.prototype, 'sendLivePayment').mockResolvedValue()
  const returning = vi.spyOn(PeerPayClient.prototype, 'sendPayment').mockResolvedValue(undefined)
  const credit = vi.spyOn(PeerPayClient.prototype, 'acceptPayment').mockResolvedValue({ paymentResult: { accepted: true } })
  const { default: profile } = await import('./constants')
  const app = await import('./peerPayClient')
  return { ...app, profile, checkpoint, getNetwork, key, send, returning, credit }
}

it.each(['staging.example', 'staging-peerpay.example'])('pins the TTN relay for both directions on %s', async host => {
  const { profile, checkpoint, peerPayClient, sendPayment, sendReturn, send, returning, credit } = await fixture(host, 'testnet')
  expect(profile).toMatchObject({ messageboxURL: staging, networkPreset: 'teratestnet' })
  expect(await peerPayClient.receiptNetwork()).toBe('ttn')
  const counts = [checkpoint.mock.calls.length]
  await sendPayment(payment)
  counts.push(checkpoint.mock.calls.length)
  await sendReturn(payment)
  counts.push(checkpoint.mock.calls.length)
  await peerPayClient.acceptPayment(notice)
  counts.push(checkpoint.mock.calls.length)
  expect(counts.every((count, index) => index === 0 || count > counts[index - 1])).toBe(true)
  expect(credit.mock.calls[0][0]).toBe(notice)
  expect(checkpoint).toHaveBeenCalledWith({ height: 44000 })
  expect(send).toHaveBeenCalledWith(payment, staging)
  expect(returning).toHaveBeenCalledWith(payment, staging)
})

it.each(['localhost:5173', 'peerpay.metanet.app', 'stagingish.example', 'elsewhere.example'])(
  'keeps the mainnet route on %s without requesting a staging header', async host => {
    const { profile, checkpoint, peerPayClient } = await fixture(host, 'mainnet')
    expect(profile).toMatchObject({ messageboxURL: production, networkPreset: 'mainnet' })
    expect(await peerPayClient.receiptNetwork()).toBe('main')
    expect(checkpoint).not.toHaveBeenCalled()
  })

it.each([
  ['staging.example', 'mainnet', 'Terra'],
  ['peerpay.metanet.app', 'testnet', 'mainnet']
] as const)('stops a %s wallet mismatch before listing, sending, returning or crediting', async (host, network, expected) => {
  const { peerPayClient, sendPayment, sendReturn, send, returning, credit, checkpoint } = await fixture(host, network)
  await expect(peerPayClient.receiptNetwork()).rejects.toThrow(expected)
  await expect(sendPayment(payment)).rejects.toThrow(expected)
  await expect(sendReturn(payment)).rejects.toThrow(expected)
  await expect(peerPayClient.acceptPayment(notice)).rejects.toThrow(expected)
  expect(checkpoint).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
  expect(returning).not.toHaveBeenCalled()
  expect(credit).not.toHaveBeenCalled()
})

it('checks a staging wallet again before each operation and distinguishes an unavailable header', async () => {
  const { peerPayClient, sendPayment, sendReturn, send, returning, credit, checkpoint } = await fixture('staging.example', 'testnet')
  expect(await peerPayClient.receiptNetwork()).toBe('ttn')
  checkpoint.mockResolvedValueOnce({ header: '00'.repeat(80) })
    .mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ header: 'malformed' })
  await expect(sendPayment(payment)).rejects.toThrow('Switch')
  await expect(sendReturn(payment)).rejects.toThrow('try again')
  await expect(peerPayClient.acceptPayment(notice)).rejects.toThrow('try again')
  expect(send).not.toHaveBeenCalled()
  expect(returning).not.toHaveBeenCalled()
  expect(credit).not.toHaveBeenCalled()
})

it('stops before the next wallet action if the user has changed profiles since connecting', async () => {
  const { peerPayClient, sendPayment, sendReturn, send, returning, credit, key } = await fixture('localhost', 'mainnet')
  await peerPayClient.getIdentityKey()
  key.mockResolvedValue({ publicKey: '0379be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' })
  await expect(sendReturn(payment)).rejects.toThrow('profile')
  await expect(sendPayment(payment)).rejects.toThrow('profile')
  await expect(peerPayClient.acceptPayment(notice)).rejects.toThrow('profile')
  expect(returning).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
  expect(credit).not.toHaveBeenCalled()
})

it('preserves a confirmed credit but stops a return if the profile changes before funding', async () => {
  const { peerPayClient, sendReturn, returning, credit, key } = await fixture('staging.example', 'testnet')
  await peerPayClient.getIdentityKey()
  await peerPayClient.acceptPayment(notice)
  expect(credit).toHaveBeenCalledOnce()
  key.mockResolvedValue({ publicKey: '0379be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' })
  await expect(sendReturn(payment)).rejects.toThrow('profile')
  expect(returning).not.toHaveBeenCalled()
})
