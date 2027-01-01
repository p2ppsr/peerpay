import { afterEach, expect, it, vi } from 'vitest'
import { P2PKH, PrivateKey, Transaction, WalletClient } from '@bsv/sdk'
import { MessageBoxClient } from '@bsv/message-box-client'
import { installWalletSession } from './walletSession.fixture'
const first = PrivateKey.fromRandom().toPublicKey()
const second = PrivateKey.fromRandom().toPublicKey().toString()
const sender = PrivateKey.fromRandom().toPublicKey().toString()
const tx = new Transaction()
tx.addOutput({ satoshis: 5000, lockingScript: new P2PKH().lock(first.toAddress()) })
const host = 'https://relay.invalid'
const notice = () => ({ messageId: 'receipt', ackRevision:'a'.repeat(64), sender, created_at: '', updated_at: '', body: {
  amount: 5000, transaction: tx.toAtomicBEEF(), customInstructions: { derivationPrefix: 'AQ==', derivationSuffix: 'Ag==' }
} })
let restoreSession: (() => void) | undefined
afterEach(() => { restoreSession?.(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.resetModules() })
async function fixture(change: string, live = false) {
  const location = new URL('https://local.invalid')
  vi.stubGlobal('window', { location }); vi.stubGlobal('location', location); vi.stubGlobal('origin', location.origin)
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected service request')))
  let creditedOnce = false
  let derived = false, finalRead = false, postCreditReads = 0
  let identity = first.toString(), network: 'mainnet' | 'testnet' = 'mainnet', armed = false
  let generation = 0
  let expiredAtIdentity = false
  const session = installWalletSession(() => ({ identityKey: identity, network, generation }))
  restoreSession = session.restore
  const credits: string[] = [], acknowledgments: string[] = []
  vi.spyOn(WalletClient.prototype, 'listActions').mockResolvedValue({totalActions:0,actions:[]})
  vi.spyOn(WalletClient.prototype, 'getNetwork').mockImplementation(async () => {
    if (creditedOnce && change === 'expiry identity' && !expiredAtIdentity) {
      generation++
      expiredAtIdentity = true
    }
    if (finalRead) { identity = second; finalRead = false }
    return { network }
  })
  vi.spyOn(WalletClient.prototype, 'getPublicKey').mockImplementation(async args => {
    if (args.identityKey) {
      const publicKey = change === 'transient after credit' && creditedOnce ? second : identity
      if (change === 'transient after credit' && creditedOnce) identity = first.toString()
      if (armed && change === 'identity network') network = 'testnet'
      if (creditedOnce) postCreditReads++
      if (armed && ((change === 'final network' && derived) ||
        (change === 'ack final network' && postCreditReads === 2))) finalRead = true
      return { publicKey }
    }
    derived = true
    if (armed && change === 'derive') identity = second
    if (armed && change === 'network') network = 'testnet'
    return { publicKey: first.toString() }
  })
  vi.spyOn(WalletClient.prototype, 'internalizeAction').mockImplementation(async () => {
    credits.push(identity)
    creditedOnce = true
    if (change === 'expiry credit' || change === 'expiry credit profile') generation++
    if (change === 'expiry credit profile') identity = second
    if (change === 'credit' || change === 'lost credit') identity = second
    if (change === 'lost credit') throw new Error('Lost credit response')
    return { accepted: true }
  })
  type Relay = { readInboxPage: (box: string, options: { host?: string }) => Promise<unknown>; acknowledgeInboxMessage: (...args: unknown[]) => Promise<string> }
  vi.spyOn(MessageBoxClient.prototype as unknown as Relay, 'readInboxPage').mockImplementation(async (_box, options) => {
    if (armed && change === 'lookup') identity = second
    return { host: options.host ?? host, messages: [notice()], offset: 0, nextOffset: 1, hasMore: false }
  })
  const ack = async function (this: { walletClient: WalletClient }) {
    await this.walletClient.getPublicKey({ identityKey: true })
    acknowledgments.push(identity)
    if (change === 'ack') identity = second
    if (change === 'expiry ack') generation++
    return 'success'
  }
  vi.spyOn(MessageBoxClient.prototype as unknown as Relay, 'acknowledgeInboxMessage').mockImplementation(ack)
  vi.spyOn(MessageBoxClient.prototype, 'acknowledgeMessage').mockImplementation(ack)
  vi.spyOn(MessageBoxClient.prototype, 'listenForLiveMessages').mockImplementation(async ({ onMessage }) => onMessage(notice()))
  const create = vi.spyOn(WalletClient.prototype, 'createAction').mockRejectedValue(new Error('Unexpected refund'))
  const { peerPayClient } = await import('./peerPayClient')
  const { acceptIncomingPayment, rejectIncomingPayment } = await import('./paymentCompatibility')
  const { WalletNetworkError } = await import('./paymentReview')
  expect(await peerPayClient.getIdentityKey()).toBe(first.toString())
  const listed = (await peerPayClient.listIncomingPaymentsPage({ host })).payments
  if (live) {
    listed.length = 0
    await peerPayClient.listenForLivePayments({ overrideHost: host, onPayment: payment => listed.push(payment) })
  }
  const payment = listed[0]
  armed = true
  const credited = vi.fn()
  const run = async (kind: string) => {
    try { await (kind === 'accept' ? acceptIncomingPayment(payment) : rejectIncomingPayment(payment, credited)) }
    catch (error) { return error }
  }
  return { run, credits, acknowledgments, credited, create, WalletNetworkError, bind: session.bind }
}
it.each(['lookup','derive','network','identity network','final network'])('stops before credit after %s', async point => {
  const f = await fixture(point)
  expect(await f.run('accept')).toBeInstanceOf(f.WalletNetworkError)
  expect(f.credits).toEqual([]); expect(f.acknowledgments).toEqual([])
})
it.each(['lookup','derive','network','identity network','final network'])('stops return credit after %s', async point => {
  const f = await fixture(point, true)
  expect(await f.run('return')).toBeInstanceOf(f.WalletNetworkError)
  expect(f.credits).toEqual([]); expect(f.acknowledgments).toEqual([])
  expect(f.create).not.toHaveBeenCalled(); expect(f.credited).not.toHaveBeenCalled()
})
it.each(['credit','lost credit','transient after credit'])('preserves uncertain result after %s', async point => {
  const f = await fixture(point), result = await f.run('return')
  expect(f.credits).toEqual([first.toString()]); expect(f.acknowledgments).toEqual([])
  expect(f.create).not.toHaveBeenCalled(); expect(f.credited).not.toHaveBeenCalled()
  expect(result).toBeInstanceOf(Error); expect(result).not.toBeInstanceOf(f.WalletNetworkError)
})
it('checks profile after acknowledgment', async () => {
  const f = await fixture('ack')
  expect(await f.run('accept')).toBeInstanceOf(Error)
})
it('does not acknowledge through a different profile after the final network read', async () => {
  const f = await fixture('ack final network')
  const result = await f.run('accept')
  expect(f.credits).toEqual([first.toString()])
  expect(f.acknowledgments).toEqual([])
  expect(result).toBeInstanceOf(Error)
  expect(result).not.toBeInstanceOf(f.WalletNetworkError)
})
it.each([false, true])('still accepts once on reviewed wallet live=%s', async live => {
  const f = await fixture('none', live)
  expect(await f.run('accept')).toBeUndefined()
  expect(f.credits).toEqual([first.toString()]); expect(f.acknowledgments).toEqual([first.toString()])
})


it('serializes received payments and releases the approval after its result', async () => {
  const f = await fixture('none')
  const results = await Promise.all([f.run('accept'),f.run('accept')])
  expect(results.filter(result => result === undefined)).toHaveLength(1)
  expect(results.find(result => result instanceof Error)).toMatchObject({message:expect.stringMatching(/already being checked/)})
  expect(results.find(result => result instanceof Error)).toBeInstanceOf(f.WalletNetworkError)
  expect(f.credits).toEqual([first.toString()])
  expect(f.acknowledgments).toEqual([first.toString()])
  expect(await f.run('accept')).toBeUndefined()
  expect(f.credits).toHaveLength(2)
})

it.each(['expiry credit','expiry ack','expiry identity'])('retains a known credit after %s without repeating it', async change => {
  const f = await fixture(change)
  expect(await f.run('accept')).toBeUndefined()
  expect(f.credits).toEqual([first.toString()])
  expect(f.acknowledgments).toEqual([first.toString()])
  expect(f.bind).toHaveBeenCalledTimes(2)
  expect(f.create).not.toHaveBeenCalled()
})

it('never recredits or acknowledges another profile when expiry coincides with a profile switch', async () => {
  const f = await fixture('expiry credit profile')
  expect(await f.run('accept')).toBeInstanceOf(Error)
  expect(f.credits).toEqual([first.toString()])
  expect(f.acknowledgments).toEqual([])
  expect(f.create).not.toHaveBeenCalled()
})
