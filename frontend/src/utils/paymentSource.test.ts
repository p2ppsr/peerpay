import { afterEach, expect, it, vi } from 'vitest'
import { Beef, LockingScript, P2PKH, PrivateKey, Transaction, Utils, type WalletInterface } from '@bsv/sdk'
import { MessageBoxClient, STANDARD_PAYMENT_MESSAGEBOX, type IncomingPayment } from '@bsv/message-box-client'
import { CompatiblePeerPayClient } from './CompatiblePeerPayClient'
import { acceptIncomingPayment, prepareIncomingPayment } from './paymentCompatibility'

const app = vi.hoisted(() => ({ peerPayClient: undefined as CompatiblePeerPayClient | undefined }))
vi.mock('./peerPayClient', () => app)
afterEach(() => vi.restoreAllMocks())

// Local, unfunded transactions. Only the decrypted transport, wallet and ACK are stubbed.
const sender = PrivateKey.fromRandom().toPublicKey().toString()
const recipient = PrivateKey.fromRandom().toPublicKey()
const lock = new P2PKH().lock(recipient.toAddress())
const previous = new Transaction()
previous.addOutput({ satoshis: 201, lockingScript: lock })
const subject = new Transaction()
subject.addInput({ sourceTransaction: previous, sourceOutputIndex: 0, unlockingScript: LockingScript.fromHex('51') })
subject.addOutput({ satoshis: 100, lockingScript: lock })
const unrelated = new Transaction()
unrelated.addOutput({ satoshis: 7, lockingScript: lock })
const atomic = subject.toAtomicBEEF()
const alternate = Transaction.fromAtomicBEEF(atomic)
alternate.addOutput({ satoshis: 10, lockingScript: lock })
const replacement = alternate.toAtomicBEEF()
const graph = new Beef()
for (const tx of [previous, subject, unrelated]) graph.mergeTransaction(tx)
const overfull = [...atomic.slice(0, 36), ...graph.toBinary()]
const host = 'https://original.invalid'
const fallback = 'https://default.invalid'
const messageId = 'payment-on-two-relays'

function notice(transaction: number[] | string) {
  return {
    sender, messageId, created_at: '', updated_at: '',
    body: { amount: 100, transaction, customInstructions: { derivationPrefix: 'AQ==', derivationSuffix: 'Ag==' } }
  }
}

function fixture(transaction: number[] | string, network: 'main' | 'ttn' = 'main') {
  const credit = vi.fn(async (_req: { tx: number[] }) => ({ accepted: true }))
  const walletClient = {
    getNetwork: async () => ({ network: network === 'main' ? 'mainnet' : 'testnet' }),
    getPublicKey: async () => ({ publicKey: recipient.toString() }), internalizeAction: credit
  } as unknown as WalletInterface
  const client = new CompatiblePeerPayClient({ walletClient, messageBoxHost: fallback, currentNetwork: async () => network })
  app.peerPayClient = client
  const fresh = [notice(transaction)]
  type Page = { messages: typeof fresh, host: string, offset: number, nextOffset: number, hasMore: boolean }
  type Relay = {
    readInboxPage(box: string, options: { host?: string, messageId?: string }): Promise<Page>
    acknowledgeInboxMessage(id: string, relay: string, revision?: string): Promise<string>
  }
  const read = vi.spyOn(MessageBoxClient.prototype as unknown as Relay, 'readInboxPage')
    .mockImplementation(async (_box, options) => ({
      host: options.host ?? fallback, offset: 0, nextOffset: 1, hasMore: false,
      // A valid payment with the same ID on the default relay is never a substitute.
      messages: structuredClone(options.host !== host ? [notice(replacement)] : fresh)
    }))
  const pagedAck = vi.spyOn(client as unknown as Relay, 'acknowledgeInboxMessage').mockResolvedValue('ok')
  const liveAck = vi.spyOn(client, 'acknowledgeMessage').mockResolvedValue('ok')
  vi.spyOn(MessageBoxClient.prototype, 'listenForLiveMessages')
    .mockImplementation(async ({ onMessage }) => onMessage(notice(transaction)))
  async function list(live = false): Promise<IncomingPayment> {
    if (!live) return (await client.listIncomingPaymentsPage({ host })).payments[0]
    const rows: IncomingPayment[] = []
    await client.listenForLivePayments({ overrideHost: host, onPayment: payment => rows.push(payment) })
    return rows[0]
  }
  return { client, list, fresh, read, credit, pagedAck, liveAck }
}

it.each([
  ['current', atomic, false],
  ['legacy', subject.toBEEF(), false],
  ['historical Atomic', overfull, false],
  ['live historical Atomic', Utils.toBase64(overfull), true]
] as const)('rereads %s on its original relay and acknowledges there after credit', async (_, transaction, live) => {
  const { list, read, credit, pagedAck, liveAck } = fixture(transaction)
  const payment = await list(live)
  await acceptIncomingPayment(payment)
  expect(read).toHaveBeenLastCalledWith(STANDARD_PAYMENT_MESSAGEBOX, { host, messageId, limit: 2 })
  expect(credit).toHaveBeenCalledOnce()
  expect(Transaction.fromAtomicBEEF(credit.mock.calls[0][0].tx).id('hex')).toBe(subject.id('hex'))
  const ack = live ? liveAck : pagedAck
  expect(ack).toHaveBeenCalledOnce()
  expect(ack.mock.invocationCallOrder[0]).toBeGreaterThan(credit.mock.invocationCallOrder[0])
  if (live) expect(liveAck).toHaveBeenCalledWith({ messageIds: [messageId], host })
  else expect(pagedAck).toHaveBeenCalledWith(messageId, host, undefined)
  expect(live ? pagedAck : liveAck).not.toHaveBeenCalled()
})

it.each(['changed', 'replaced', 'duplicate', 'missing'])('does not credit or ACK a %s payment on reread', async problem => {
  const { list, fresh, read, credit, pagedAck, liveAck } = fixture(overfull)
  const payment = await list()
  if (problem === 'changed') fresh[0].body.amount++
  if (problem === 'replaced') fresh[0] = notice(replacement)
  if (problem === 'duplicate') fresh.push(notice(overfull))
  if (problem === 'missing') fresh.pop()
  await expect(acceptIncomingPayment(payment)).rejects.toThrow('not present exactly once')
  expect(read).toHaveBeenLastCalledWith(STANDARD_PAYMENT_MESSAGEBOX, { host, messageId, limit: 2 })
  expect(credit).not.toHaveBeenCalled()
  expect(pagedAck).not.toHaveBeenCalled()
  expect(liveAck).not.toHaveBeenCalled()
})

it('keeps both SDK identity keys when preparing an older payment directly', () => {
  const payment = { sender, messageId, token: { ...notice(overfull).body, transaction: overfull } }
  const token = payment.token
  const prepared = prepareIncomingPayment(payment)
  expect(prepared.payment).toBe(payment)
  expect(prepared.payment.token).toBe(token)
  expect(Transaction.fromAtomicBEEF(prepared.payment.token.transaction).id('hex')).toBe(subject.id('hex'))
})

it('does not credit or acknowledge a notice that misstates the selected output amount', async () => {
  const { list, fresh, credit, pagedAck, liveAck } = fixture(overfull)
  fresh[0].body.amount++
  await expect(acceptIncomingPayment(await list())).rejects.toThrow()
  expect(credit).not.toHaveBeenCalled()
  expect(pagedAck).not.toHaveBeenCalled()
  expect(liveAck).not.toHaveBeenCalled()
})

const duplicate = new Beef()
duplicate.mergeTransaction(previous)
duplicate.mergeTransaction(subject)
duplicate.txs.push(duplicate.txs[1])

it.each([
  ['duplicate subject', [...atomic.slice(0, 36), ...duplicate.toBinary()]],
  ['missing subject', [...atomic.slice(0, 36), ...unrelated.toBEEF()]],
  ['truncated graph', overfull.slice(0, -1)],
  ['trailing bytes', [...overfull, 0]]
] as const)('requires one valid subject before acknowledgement (%s)', async (_, transaction) => {
  const { list, credit, pagedAck, liveAck } = fixture([...transaction])
  const payment = await list()
  expect(payment.token.transaction).toEqual(transaction)
  await expect(acceptIncomingPayment(payment)).rejects.toThrow('invalid or unsupported transaction')
  expect(credit).not.toHaveBeenCalled()
  expect(pagedAck).not.toHaveBeenCalled()
  expect(liveAck).not.toHaveBeenCalled()
})

it('leaves an ambiguous plain graph unread in the inbox before offering acceptance', async () => {
  const { client, credit, pagedAck, liveAck } = fixture(graph.toBinary())
  const page = await client.listIncomingPaymentsPage({ host })
  expect(page.payments).toHaveLength(0)
  expect(page.skipped).toBe(1)
  expect(credit).not.toHaveBeenCalled()
  expect(pagedAck).not.toHaveBeenCalled()
  expect(liveAck).not.toHaveBeenCalled()
})

it.each([false, true])('keeps an incomplete plain graph visible as unreadable and accepts a later complete proof once (base64=%s)', async encoded => {
  const missing = new Transaction()
  missing.addInput({ sourceTXID: previous.id('hex'), sourceOutputIndex: 0, unlockingScript: LockingScript.fromHex('51') })
  missing.addOutput({ satoshis: 100, lockingScript: lock })
  const incomplete = missing.toBEEF()
  const { client, fresh, list, credit, pagedAck, liveAck } = fixture(encoded ? Utils.toBase64(incomplete) : incomplete)
  const blocked = await client.listIncomingPaymentsPage({ host })
  expect(blocked.payments).toHaveLength(0)
  expect(blocked.skipped).toBe(1)
  expect(credit).not.toHaveBeenCalled()
  expect(pagedAck).not.toHaveBeenCalled()
  expect(liveAck).not.toHaveBeenCalled()
  fresh[0] = notice(atomic)
  await acceptIncomingPayment(await list())
  expect(credit).toHaveBeenCalledOnce()
  expect(pagedAck).toHaveBeenCalledOnce()
  expect(liveAck).not.toHaveBeenCalled()
})

const revision = 'a'.repeat(64)
const recorded = {
  network: 'main' as const, sender, recipient: recipient.toString(), amount: 100,
  txid: subject.id('hex'), outputIndex: 0
}
it.each([true, false])('acknowledges only the exact accepted revision on its original relay (live=%s)', async live => {
  const { client, list, fresh, credit, pagedAck, liveAck } = fixture(subject.toBEEF())
  if (live) liveAck.mockImplementationOnce(args => MessageBoxClient.prototype.acknowledgeMessage.call(client, args))
  Object.assign(fresh[0], { ackRevision: revision })
  const original = await list(live)
  credit.mockImplementationOnce(async () => {
    fresh[0] = Object.assign(notice(replacement), { ackRevision: 'b'.repeat(64) })
    return { accepted: true }
  })
  pagedAck.mockRejectedValueOnce(new Error('409: message changed'))
  await acceptIncomingPayment(original)
  expect(credit).toHaveBeenCalledOnce()
  expect(pagedAck).toHaveBeenCalledExactlyOnceWith(messageId, host, revision)
  if (live) expect(liveAck).toHaveBeenCalledExactlyOnceWith({ messageIds: [messageId], host, ackRevision: revision })
  else expect(liveAck).not.toHaveBeenCalled()
  const next = await list()
  expect(Transaction.fromAtomicBEEF(next.token.transaction).id('hex')).toBe(alternate.id('hex'))
})

it.each(['main', 'ttn'] as const)('recovers a lost %s relay response from fresh credit without a second wallet action', async network => {
  const { client, list, fresh, credit, pagedAck, liveAck } = fixture(subject.toBEEF(), network)
  Object.assign(fresh[0], { ackRevision: revision })
  pagedAck.mockRejectedValueOnce(new Error('lost response')).mockResolvedValueOnce('success')
  await acceptIncomingPayment(await list())
  const pending = await list()
  const expected = { ...recorded, network }
  const verify = vi.fn(async () => [expected])
  await client.acknowledgeCreditedPayment(pending, network, verify)
  expect(verify).toHaveBeenCalledExactlyOnceWith(expected)
  expect(credit).toHaveBeenCalledOnce()
  expect(pagedAck.mock.calls).toEqual([[messageId, host, revision], [messageId, host, revision]])
  expect(liveAck).not.toHaveBeenCalled()
})

it.each([
  ['missing', []], ['ambiguous', [recorded, recorded]], ['wrong amount', [{ ...recorded, amount: 101 }]],
  ['different output', [{ ...recorded, outputIndex: 1 }]], ['wrong network', [{ ...recorded, network: 'ttn' as const }]]
] as const)('keeps the notice on %s credit evidence without recrediting', async (_, evidence) => {
  const { client, list, fresh, credit, pagedAck, liveAck } = fixture(atomic)
  Object.assign(fresh[0], { ackRevision: revision })
  await expect(client.acknowledgeCreditedPayment(await list(), 'main', async () => evidence)).rejects.toThrow(/credit/i)
  expect(credit).not.toHaveBeenCalled()
  expect(pagedAck).not.toHaveBeenCalled()
  expect(liveAck).not.toHaveBeenCalled()
})

it('keeps the replacement after HTTP 409 and never falls back to deleting by ID', async () => {
  const credit = vi.fn(async () => {
    current = { ...notice(replacement), ackRevision: 'b'.repeat(64) }
    return { accepted: true }
  })
  const walletClient = {
    getNetwork: async () => ({ network: 'mainnet' }),
    getPublicKey: async () => ({ publicKey: recipient.toString() }), internalizeAction: credit
  } as unknown as WalletInterface
  const client = new CompatiblePeerPayClient({ walletClient, messageBoxHost: fallback })
  app.peerPayClient = client
  let current = { ...notice(subject.toBEEF()), ackRevision: revision }
  type Transport = { authenticatedFetch(url: string, args: { body: string, allowPayments: boolean, requireMutualAuth: boolean }): Promise<Response> }
  const acknowledgements: unknown[] = []
  const requests: Array<{ origin: string, paid: boolean, mutual: boolean, revision?: boolean }> = []
  vi.spyOn(client as unknown as Transport, 'authenticatedFetch').mockImplementation(async (url, args) => {
    const request = JSON.parse(args.body)
    const { origin, pathname } = new URL(url)
    requests.push({ origin, paid: args.allowPayments, mutual: args.requireMutualAuth, revision: request.includeAckRevision })
    if (pathname === '/listMessages') {
      return Response.json({ status: 'success', offset: 0, nextOffset: 1, limit: request.limit, hasMore: false, messages: [current] })
    }
    if (pathname !== '/acknowledgeMessage') throw new Error('Unexpected operation')
    acknowledgements.push(request)
    return Response.json({ status: 'error' }, { status: 409 })
  })
  const [original] = (await client.listIncomingPaymentsPage({ host })).payments
  await acceptIncomingPayment(original)
  const [next] = (await client.listIncomingPaymentsPage({ host })).payments
  expect(Transaction.fromAtomicBEEF(next.token.transaction).id('hex')).toBe(alternate.id('hex'))
  expect(credit).toHaveBeenCalledOnce()
  expect(acknowledgements).toEqual([{ expectedMessage: { messageId, ackRevision: revision } }])
  expect(requests).toEqual([true, true, undefined, true].map(revision => ({ origin: host, paid: false, mutual: true, revision })))
})
