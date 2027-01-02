import { afterEach, expect, it, vi } from 'vitest'
import { PeerPayClient, type IncomingPayment } from '@bsv/message-box-client'
import { P2PKH, Transaction, PublicKey, WalletClient } from '@bsv/sdk'
import { installWalletSession } from './walletSession.fixture'

// Public TTN block 44,000. An ordinary testnet wallet reports the same network string.
const header = '0000002022e7010e6884c1403a5e0bda1e51bc7159f88b1ae87a880d66fd1d6700000000' +
  '1000c5014d7c50c7a23c3210fedc2de592052ff4bbf93e14504966b9321ae2378253146bffff001d86d70c05'
const production = 'https://messagebox.babbage.systems'
const staging = 'https://staging-messagebox.babbage.systems'
const payment = { recipient: '0379be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', amount: 100 }
// Synthetic transaction for history lookup. Routing stops at the SDK boundary.
const routed = new Transaction()
routed.addOutput({ satoshis: 100, lockingScript: new P2PKH().lock(PublicKey.fromString(payment.recipient).toAddress()) })
const notice: IncomingPayment = {
  messageId: 'fixture', sender: payment.recipient,
  token: { amount: 100, transaction: routed.toAtomicBEEF(), customInstructions: { derivationPrefix: 'AQ==', derivationSuffix: 'Ag==' } }
}

let restoreSession: (()=>void)|undefined
afterEach(() => {
  restoreSession?.()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.resetModules()
})

async function fixture(host: string, network: 'testnet' | 'mainnet') {
  restoreSession=installWalletSession(()=>({identityKey:'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',network})).restore
  const location = new URL('https://' + host)
  vi.stubGlobal('location', location)
  vi.stubGlobal('window', { location })
  vi.stubGlobal('origin', location.origin)
  const key = vi.spyOn(WalletClient.prototype, 'getPublicKey')
    .mockResolvedValue({ publicKey: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' })
  const getNetwork = vi.spyOn(WalletClient.prototype, 'getNetwork').mockResolvedValue({ network })
  const checkpoint = vi.spyOn(WalletClient.prototype, 'getHeaderForHeight').mockResolvedValue({ header })
  vi.spyOn(WalletClient.prototype, 'listActions').mockResolvedValue({ totalActions: 0, actions: [] })
  const send = vi.spyOn(PeerPayClient.prototype, 'sendLivePayment').mockResolvedValue()
  const returning = vi.spyOn(PeerPayClient.prototype, 'sendPayment').mockResolvedValue(undefined)
  const credit = vi.spyOn(PeerPayClient.prototype, 'acceptPayment').mockResolvedValue({ paymentResult: { accepted: true } })
  const { default: profile } = await import('./constants')
  const app = await import('./peerPayClient')
  const discover = vi.spyOn(app.peerPayClient, 'queryAdvertisements').mockResolvedValue([])
  const quote = vi.spyOn(app.peerPayClient, 'getMessageBoxQuote').mockResolvedValue({
    recipientFee: 0, deliveryFee: 0, deliveryAgentIdentityKey: payment.recipient
  })
  return { ...app, profile, checkpoint, getNetwork, key, send, returning, credit, discover, quote }
}

it.each(['staging.example', 'staging-peerpay.example'])('pins the TTN relay for both directions on %s', async host => {
  const { profile, checkpoint, discover, quote, peerPayClient, sendPayment, sendReturn, send, returning, credit } = await fixture(host, 'testnet')
  expect(profile).toMatchObject({ messageboxURL: staging, networkPreset: 'teratestnet' })
  expect(await peerPayClient.receiptNetwork()).toBe('ttn')
  await sendPayment(payment)
  await sendReturn(payment)
  await peerPayClient.acceptPayment(notice)
  expect(credit.mock.calls[0][0]).toBe(notice)
  expect(checkpoint.mock.calls.length).toBeGreaterThanOrEqual(7)
  expect(discover).not.toHaveBeenCalled()
  expect(quote).toHaveBeenCalledTimes(2)
  expect(quote).toHaveBeenCalledWith(expect.objectContaining({ recipient: payment.recipient }), staging)
  expect(checkpoint).toHaveBeenCalledWith({ height: 44000 })
  expect(send).toHaveBeenCalledWith(payment, staging)
  expect(returning).toHaveBeenCalledWith(payment, staging)
})

it('refuses fees even on the pinned Terra inbox', async () => {
  const { sendPayment, sendReturn, quote, discover, send, returning } = await fixture('staging.example', 'testnet')
  quote.mockResolvedValue({ recipientFee: 0, deliveryFee: 1, deliveryAgentIdentityKey: payment.recipient })
  const { InboxUnavailable } = await import('./paymentReview')
  await expect(sendPayment(payment)).rejects.toBeInstanceOf(InboxUnavailable)
  await expect(sendReturn(payment)).rejects.toBeInstanceOf(InboxUnavailable)
  expect(discover).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
  expect(returning).not.toHaveBeenCalled()
})

it.each(['sendPayment', 'sendReturn'] as const)('rechecks the wallet after the quote before %s', async action => {
  const app = await fixture('staging.example', 'testnet')
  app.quote.mockImplementation(async () => {
    app.key.mockResolvedValue({ publicKey: payment.recipient })
    return { recipientFee: 0, deliveryFee: 0, deliveryAgentIdentityKey: payment.recipient }
  })
  await expect(app[action](payment)).rejects.toThrow('profile')
  expect(app.send).not.toHaveBeenCalled()
  expect(app.returning).not.toHaveBeenCalled()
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

it('uses the TTN checkpoint during exact-credit cleanup without another wallet action', async () => {
  const { peerPayClient, credit, send, returning, profile, checkpoint } = await fixture('staging.example', 'testnet')
  const recipient = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
  const tx = new Transaction()
  tx.addOutput({ satoshis: 100, lockingScript: new P2PKH().lock(PublicKey.fromString(recipient).toAddress()) })
  const sender = '0379be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
  const original = { network: 'ttn' as const, amount: 100, outputIndex: 0, recipient, sender, txid: tx.id('hex') }
  const ackRevision = 'd'.repeat(64)
  const messageId = 'restored-payment'
  const host = profile.messageboxURL
  const row = { messageId, sender, ackRevision, body: { ...notice.token, transaction: tx.toAtomicBEEF() } }
  type Relay = {
    readInboxPage(): Promise<unknown>
    acknowledgeInboxMessage(id: string, host: string, revision: string): Promise<string>
  }
  const relay = peerPayClient as unknown as Relay
  vi.spyOn(relay, 'readInboxPage').mockImplementation(async () => ({
    messages: [structuredClone(row)], host, offset: 0, nextOffset: 1, hasMore: false
  }))
  const ack = vi.spyOn(relay, 'acknowledgeInboxMessage').mockResolvedValue('success')
  const [incoming] = (await peerPayClient.listIncomingPaymentsPage({ host })).payments
  const verify = vi.fn(async () => [original])
  checkpoint.mockResolvedValueOnce({ header: '00'.repeat(80) })
  await expect(peerPayClient.acknowledgeCreditedPayment(incoming, 'ttn', verify)).rejects.toThrow('Switch')
  expect(verify).not.toHaveBeenCalled()
  expect(ack).not.toHaveBeenCalled()
  await peerPayClient.acknowledgeCreditedPayment(incoming, 'ttn', verify)
  expect(verify).toHaveBeenCalledExactlyOnceWith(original)
  expect(checkpoint).toHaveBeenCalledWith({ height: 44000 })
  expect(ack).toHaveBeenCalledExactlyOnceWith(messageId, host, ackRevision)
  expect(credit).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
  expect(returning).not.toHaveBeenCalled()
})

const walletIdentity = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
async function recoveryFixture(terra = false) {
  const app = await fixture(terra ? 'staging.example' : 'peerpay.metanet.app', terra ? 'testnet' : 'mainnet')
  const { peerPayClient, profile } = app
  const tx = new Transaction()
  const lockingScript = new P2PKH().lock(PublicKey.fromString(walletIdentity).toAddress())
  tx.addOutput({ satoshis: 5000, lockingScript })
  const row = {
    messageId: 'replayed', sender: payment.recipient, ackRevision: 'a'.repeat(64),
    body: { ...notice.token, amount: 5000, transaction: tx.toAtomicBEEF() }
  }
  const original = {
    txid: tx.id('hex'), status: 'unproven' as const, labels: ['peerpay'], satoshis: 5000,
    isOutgoing: false, description: 'PeerPay payment received', version: 1, lockTime: 0,
    outputs: [{
      satoshis: 5000, spendable: false, basket: 'default', outputIndex: 0,
      lockingScript: lockingScript.toHex(), tags: [], outputDescription: 'Payment received'
    }]
  }
  const host = profile.messageboxURL
  type Relay = {
    readInboxPage(): Promise<unknown>
    acknowledgeInboxMessage(id: string, host: string, revision: string): Promise<string>
  }
  const relay = peerPayClient as unknown as Relay
  vi.spyOn(relay, 'readInboxPage').mockImplementation(async () => ({
    messages: [structuredClone(row)], host, offset: 0, nextOffset: 1, hasMore: false
  }))
  const ack = vi.spyOn(relay, 'acknowledgeInboxMessage').mockResolvedValue('success')
  const history = vi.spyOn(WalletClient.prototype, 'listActions')
    .mockResolvedValue({ totalActions: 1, actions: [original] })
  const list = async () => (await peerPayClient.listIncomingPaymentsPage({ host })).payments[0]
  return { ...app, host, original, row, ack, history, list }
}

it.each([false, true])('never imports or returns an existing spent output on a second device (Terra=%s)', async terra => {
  const { list, history, ack, row, host, credit, returning } = await recoveryFixture(terra)
  const { rejectIncomingPayment } = await import('./paymentCompatibility')
  await expect(rejectIncomingPayment(await list())).rejects.toThrow(/already received/i)
  expect(credit).not.toHaveBeenCalled()
  expect(returning).not.toHaveBeenCalled()
  expect(history).toHaveBeenCalledWith(expect.objectContaining({
    labels: ['peerpay'], includeOutputs: true, includeOutputLockingScripts: true, includeLabels: true
  }))
  expect(ack).toHaveBeenCalledExactlyOnceWith(row.messageId, host, row.ackRevision)
})

it('rechecks fresh history when the first conditional cleanup response is lost', async () => {
  const { list, ack, history, credit, peerPayClient } = await recoveryFixture()
  ack.mockRejectedValueOnce(new Error('lost'))
  await expect(peerPayClient.acceptPayment(await list())).rejects.toThrow()
  await expect(peerPayClient.acceptPayment(await list())).rejects.toThrow(/already received/i)
  expect(credit).not.toHaveBeenCalled()
  expect(history.mock.calls.length).toBeGreaterThanOrEqual(2)
  expect(ack).toHaveBeenCalledTimes(2)
})

it.each(['missing', 'duplicate', 'partial', 'wrong script', 'wrong amount', 'wrong label', 'outgoing', 'wrong basket', 'no revision', 'pending', 'changed after read', 'switched profile'])(
  'does not fund or erase anything on %s history', async problem => {
    const { list, original, history, ack, row, credit, peerPayClient, key } = await recoveryFixture()
    if (problem === 'missing') history.mockRejectedValue(new Error('unavailable'))
    if (problem === 'duplicate') history.mockResolvedValue({ totalActions: 2, actions: [original, original] })
    if (problem === 'partial') history.mockResolvedValue({ totalActions: 2, actions: [original] })
    if (problem === 'wrong script') original.outputs[0].lockingScript = '51'
    if (problem === 'wrong amount') original.outputs[0].satoshis++
    if (problem === 'wrong label') original.labels = ['different']
    if (problem === 'outgoing') original.isOutgoing = true
    if (problem === 'wrong basket') original.outputs[0].basket = 'other'
    if (problem === 'no revision') Reflect.deleteProperty(row, 'ackRevision')
    if (problem === 'pending') history.mockResolvedValue({ totalActions: 1, actions: [{ ...original, status: 'unsigned' }] })
    if (problem === 'changed after read') history.mockResolvedValueOnce({ totalActions: 1, actions: [original] })
      .mockResolvedValue({ totalActions: 0, actions: [] })
    if (problem === 'switched profile') history.mockImplementationOnce(async () => {
      key.mockResolvedValue({ publicKey: payment.recipient })
      return { totalActions: 0, actions: [] }
    })
    await expect(peerPayClient.acceptPayment(await list())).rejects.toThrow()
    expect(credit).not.toHaveBeenCalled()
    expect(ack).not.toHaveBeenCalled()
  })

it('checks a completed notice without ever importing it when wallet history is empty', async () => {
  const { list, history, ack, credit, peerPayClient } = await recoveryFixture()
  history.mockResolvedValue({ totalActions: 0, actions: [] })
  await expect(peerPayClient.clearReceivedNotice(await list())).rejects.toThrow()
  expect(credit).not.toHaveBeenCalled()
  expect(ack).not.toHaveBeenCalled()
})

it('checks spent and spendable history through the last page, never the unspent list', async () => {
  const { list, original, history, ack, credit, peerPayClient } = await recoveryFixture()
  original.outputs[0].spendable = true
  const earlier = Array.from({ length: 100 }, (_, i) => ({ ...original, txid: i.toString(16).padStart(64, '0') }))
  history.mockImplementation(async args => ({
    totalActions: 101, actions: args.offset ? [{ ...original, status: 'completed' as const }] : earlier
  }))
  await peerPayClient.clearReceivedNotice(await list())
  expect(history.mock.calls.map(([call]) => call.offset)).toEqual([0, 100])
  expect(credit).not.toHaveBeenCalled()
  expect(ack).toHaveBeenCalledOnce()
})

it('receives once, then clears a re-listed original without repeating wallet work after acknowledgement loss', async () => {
  const { list, ack, original, history, peerPayClient, credit, row, host } = await recoveryFixture()
  credit.mockRestore()
  const internalize = vi.spyOn(WalletClient.prototype, 'internalizeAction').mockResolvedValue({ accepted: true })
  history.mockResolvedValueOnce({ totalActions: 0, actions: [] })
  ack.mockRejectedValueOnce(new Error('offline'))
  await expect(peerPayClient.acceptPayment(await list())).resolves.toMatchObject({ paymentResult: { accepted: true } })
  original.outputs[0].spendable = false
  await peerPayClient.clearReceivedNotice(await list())
  expect(internalize).toHaveBeenCalledOnce()
  expect(ack.mock.calls).toEqual([[row.messageId, host, row.ackRevision], [row.messageId, host, row.ackRevision]])
})
