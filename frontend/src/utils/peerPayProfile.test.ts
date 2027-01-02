import { afterEach, expect, it, vi } from 'vitest'
import { LockingScript, Transaction, UnlockingScript, WalletClient, WERR_INSUFFICIENT_FUNDS } from '@bsv/sdk'
import { decodePeerPayBody, MessageBoxClient } from '@bsv/message-box-client'
import { installWalletSession } from './walletSession.fixture'

const first = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const second = '03' + first.slice(2)
const payment = { recipient: second, amount: 5000 }
const hosted = 'https://peerpay.metanet.app'
const local = 'http://localhost:5173'

let restoreSession: (() => void) | undefined
afterEach(() => {
  restoreSession?.()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.resetModules()
})

// Exercise real BRC-29 and Go fee derivation. Both profiles, the unfunded
// proposal and relay are fixtures. Never contact a real wallet or service.
async function fixture(url: string, change: 'route' | 'derive' | 'fee' | 'proposal' | 'sign' | 'network' | 'final network' | 'never', preparation?: { at: number; error: Error }) {
  const location = new URL(url)
  vi.stubGlobal('location', location)
  vi.stubGlobal('origin', location.origin)
  vi.stubGlobal('window', { location })
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected remote request')))
  let identity = first
  let testnet = false
  let generation = 0
  restoreSession = installWalletSession(() => ({ identityKey: identity, network: testnet ? 'testnet' : 'mainnet', generation })).restore
  let derived = 0
  let finalRead = false
  const switchAt = (point: string) => { if (point === change) identity = second }
  vi.spyOn(WalletClient.prototype, 'getNetwork').mockImplementation(async () => {
    if (finalRead) { identity = second; finalRead = false }
    return { network: testnet ? 'testnet' : 'mainnet' }
  })
  vi.spyOn(WalletClient.prototype, 'createHmac').mockResolvedValue({ hmac: Array(32).fill(4) })
  vi.spyOn(WalletClient.prototype, 'getPublicKey').mockImplementation(async args => {
    if (args.identityKey) {
      const publicKey = identity
      if (change === 'final network' && derived > 0) finalRead = true
      return { publicKey }
    }
    switchAt(++derived === 1 ? 'derive' : 'fee')
    if (preparation?.at === derived) throw preparation.error
    if (change === 'network') testnet = true
    return { publicKey: first }
  })
  vi.spyOn(MessageBoxClient.prototype, 'queryAdvertisements').mockImplementation(async () => {switchAt('route');return [{host:'https://relay.invalid',txid:'11'.repeat(32),outputIndex:0,lockingScript:LockingScript.fromHex('51'),beef:[1]}]})
  vi.spyOn(MessageBoxClient.prototype,'getMessageBoxQuote').mockResolvedValue({deliveryAgentIdentityKey:first,recipientFee:0,deliveryFee:0})
  let template: Transaction
  const proposals: string[] = []
  const create = vi.spyOn(WalletClient.prototype, 'createAction').mockImplementation(async args => {
    proposals.push(identity)
    const source = new Transaction()
    const total = (args.outputs ?? []).reduce((sum, output) => sum + output.satoshis, 0)
    source.addOutput({ satoshis: total + 1, lockingScript: LockingScript.fromHex('51') })
    template = new Transaction()
    template.addInput({
      sourceTransaction: source, sourceOutputIndex: 0, unlockingScript: UnlockingScript.fromHex('51')
    })
    for (const output of args.outputs ?? []) {
      template.addOutput({ satoshis: output.satoshis, lockingScript: LockingScript.fromHex(output.lockingScript) })
    }
    switchAt('proposal')
    return { signableTransaction: { reference: 'AQ==', tx: template.toAtomicBEEF() } }
  })
  const sign = vi.spyOn(WalletClient.prototype, 'signAction').mockImplementation(async () => {
    switchAt('sign')
    return { txid: template.id('hex'), tx: template.toAtomicBEEF() }
  })
  const abort = vi.spyOn(WalletClient.prototype, 'abortAction').mockResolvedValue({ aborted: true })
  const live = vi.spyOn(MessageBoxClient.prototype, 'sendLiveMessage').mockRejectedValue(new Error('lost response'))
  const http = vi.spyOn(MessageBoxClient.prototype, 'sendMessage').mockRejectedValue(new Error('lost response'))
  const { peerPayClient, sendPayment, sendReturn } = await import('./peerPayClient')
  const { creationRefusal } = await import('./paymentReview')
  expect(await peerPayClient.getIdentityKey()).toBe(first)
  const run = async (kind: 'send' | 'return') => {
    try {
      await (kind === 'send' ? sendPayment(payment) : sendReturn(payment))
    } catch (error) {
      return { error, refusal: creationRefusal(error, kind) }
    }
    throw new Error('Unexpected payment')
  }
  return {
    create, sign, abort, live, http, proposals, run,
    send: (amount: number) => sendPayment({ ...payment, amount }),
    renewSession: () => { generation++ }
  }
}

it.each([
  [local, 'send', 'route'], [local, 'send', 'derive'], [local, 'return', 'derive'],
  [hosted, 'send', 'derive'], [hosted, 'send', 'fee'], [hosted, 'return', 'derive'],
  [local, 'send', 'network'], [local, 'return', 'network'],
  [local, 'send', 'final network'], [local, 'return', 'final network']
] as const)('stops %s %s before funding after a change during %s', async (url, kind, change) => {
  const { run, proposals, sign, live, http } = await fixture(url, change)
  const { refusal } = await run(kind)
  expect(proposals).toEqual([])
  expect(sign).not.toHaveBeenCalled()
  expect(live).not.toHaveBeenCalled()
  expect(http).not.toHaveBeenCalled()
  expect(refusal).toMatch(change === 'network' ? /mainnet/i : /profile/i)
})

it.each(['send', 'return'] as const)('does not sign or abort a %s proposal in a different profile', async kind => {
  const { run, proposals, sign, abort, live, http } = await fixture(local, 'proposal')
  const { refusal } = await run(kind)
  expect(proposals).toEqual([first])
  expect(sign).not.toHaveBeenCalled()
  expect(abort).not.toHaveBeenCalled()
  expect(live).not.toHaveBeenCalled()
  expect(http).not.toHaveBeenCalled()
  expect(refusal).toBeUndefined()
})

it.each(['send', 'return'] as const)('keeps %s under review if the profile changes after signing', async kind => {
  const { run, proposals, sign, live, http } = await fixture(local, 'sign')
  const { refusal } = await run(kind)
  expect(proposals).toEqual([first])
  expect(sign).toHaveBeenCalledOnce()
  expect(live).not.toHaveBeenCalled()
  expect(http).not.toHaveBeenCalled()
  expect(refusal).toBeUndefined()
})

it.each(['send', 'return'] as const)('still delivers one %s from the reviewed profile', async kind => {
  const { run, proposals, sign, live, http } = await fixture(local, 'never')
  const { error, refusal } = await run(kind)
  expect(error).toMatchObject({ message: 'lost response' })
  expect(proposals).toEqual([first])
  expect(sign).toHaveBeenCalledOnce()
  expect(live).toHaveBeenCalledTimes(kind === 'send' ? 1 : 0)
  expect(http).toHaveBeenCalledTimes(kind === 'return' ? 1 : 0)
  expect(refusal).toBeUndefined()
})

it.each(['send', 'return'] as const)('explains an unsupported %s session before any payment request', async kind => {
  const { run, proposals, sign, live, http } = await fixture(local, 'never')
  restoreSession?.()
  Object.defineProperty(WalletClient.prototype,'bindSession',{configurable:true,writable:true,value:async()=>{throw Object.assign(new Error('Unsupported'),{code:'WALLET_SESSION_UNSUPPORTED'})}})
  const { refusal } = await run(kind)
  expect(refusal).toMatch(/updated wallet.*reconnect.*review/i)
  expect(proposals).toEqual([])
  expect(sign).not.toHaveBeenCalled()
  expect(live).not.toHaveBeenCalled()
  expect(http).not.toHaveBeenCalled()
})

for (const kind of ['send', 'return'] as const) {
  it.each([
    ['desktop', { code: 'ERR_PERMISSION_DENIED' }],
    ['mobile', { code: 1, permissionDenied: true }]
  ] as const)(`recognizes a %s refusal of the first unsigned ${kind} proposal`, async (_source, fields) => {
    const { create, run, sign, live, http } = await fixture(hosted, 'never')
    create.mockRejectedValueOnce(Object.assign(new Error('Private wallet detail'), fields))
    const { error, refusal } = await run(kind)
    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0][0].options?.signAndProcess).toBe(false)
    expect(error).toMatchObject({
      name: 'PeerPaySettlementError', stage: 'wallet-create', code: 'brc29.build_failed', walletCode: 'WERR_UNAUTHORIZED'
    })
    expect(refusal).toBe(kind === 'return' ? 'Your wallet did not approve it.' : 'Payment not approved by your wallet.')
    expect(sign).not.toHaveBeenCalled()
    expect(live).not.toHaveBeenCalled()
    expect(http).not.toHaveBeenCalled()
  })

  it.each([
    ['mobile', Object.assign(new Error('Wallet detail'), { code: 7 })],
    ['HTTP', new WERR_INSUFFICIENT_FUNDS(108302, 1)],
    ['bundled HTTP', Object.assign(new WERR_INSUFFICIENT_FUNDS(108302, 1), { name: 'a' })]
  ] as const)(`reports low funds once for a %s unsigned ${kind} proposal`, async (_source, reason) => {
    const { create, run, sign, live, http } = await fixture(hosted, 'never')
    create.mockRejectedValueOnce(reason)
    const { error, refusal } = await run(kind)
    expect(error).toMatchObject({
      name: 'PeerPaySettlementError', stage: 'wallet-create', code: 'brc29.build_failed', walletCode: 'WERR_INSUFFICIENT_FUNDS'
    })
    expect(refusal).toBe('Not enough funds. Check your balance and fees.')
    expect(create).toHaveBeenCalledOnce()
    expect(sign).not.toHaveBeenCalled()
    expect(live).not.toHaveBeenCalled()
    expect(http).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    ['canonical denial with a transaction', { code: 'WERR_UNAUTHORIZED', txid: 'ab'.repeat(32) }],
    ['named denial during a timeout', { name: 'WERR_UNAUTHORIZED', code: 'TIMEOUT' }],
    ['named denial while interrupted', { name: 'WERR_UNAUTHORIZED', walletInterrupted: true }],
    ['canonical shortfall with a transaction', { code: 'WERR_INSUFFICIENT_FUNDS', txid: 'ab'.repeat(32) }],
    ['changed session with a transaction', { code: 'WALLET_SESSION_CHANGED', txid: 'ab'.repeat(32) }],
    ['changed session during interruption', { code: 'WALLET_SESSION_CHANGED', walletInterrupted: true }],
    ['typed shortfall with a conflicting name', Object.assign(new WERR_INSUFFICIENT_FUNDS(108302, 1), { name: 'WERR_REVIEW_ACTIONS' })],
    ['mixed HTTP evidence', Object.assign(new WERR_INSUFFICIENT_FUNDS(108302, 1), { txid: 'ab'.repeat(32) })],
    ['invalid shortfall', new WERR_INSUFFICIENT_FUNDS(1, 2)],
    ['low funds text alone', new Error('Insufficient funds')],
    ['interrupted low funds', { code: 7, walletInterrupted: true }],
    ['ambiguous low funds', { code: 7, txid: 'ab'.repeat(32) }],
    ['conflicting low funds', { code: 7, permissionDenied: true }],
    ['string numeral', { code: '7' }],
    ['message alone', new Error('Permission denied.')],
    ['timeout', { code: 'ETIMEDOUT' }],
    ['generic code', { code: 1 }],
    ['interruption', { code: 1, permissionDenied: true, walletInterrupted: true }],
    ['mixed evidence', { code: 'ERR_PERMISSION_DENIED', txid: 'ab'.repeat(32) }],
    ['untyped flag', { code: 1, permissionDenied: 'true' }]
  ] as const)(`keeps an ambiguous ${kind} under review after %s`, async (_detail, reason) => {
    const { create, run } = await fixture(hosted, 'never')
    create.mockRejectedValueOnce(reason instanceof Error ? reason : Object.assign(new Error('Permission denied.'), reason))
    const { error, refusal } = await run(kind)
    expect(error).toMatchObject({ stage: 'wallet-create', code: 'brc29.build_failed' })
    expect(refusal).toBeUndefined()
  })

  it.each([
    Object.assign(new Error('Permission denied.'), { code: 'ERR_PERMISSION_DENIED' }),
    Object.assign(new Error('Insufficient funds.'), { code: 7 }),
    new WERR_INSUFFICIENT_FUNDS(108302, 1)
  ])(`retains uncertainty when a refusal arrives during ${kind} signing (%#)`, async reason => {
    const { run, sign, live, http } = await fixture(local, 'never')
    sign.mockRejectedValueOnce(reason)
    const { error, refusal } = await run(kind)
    expect(sign).toHaveBeenCalledOnce()
    expect(error).toMatchObject({ stage: 'wallet-sign', code: 'brc29.build_failed' })
    expect(refusal).toBeUndefined()
    expect(live).not.toHaveBeenCalled()
    expect(http).not.toHaveBeenCalled()
  })
}

it.each([
  ['send', 1], ['send', 2], ['return', 1]
] as const)('stops before funding on a %s preparation shortfall at key %i', async (kind, at) => {
  const { create, sign, live, http, run } = await fixture(hosted, 'never', { at, error: new WERR_INSUFFICIENT_FUNDS(108302, 1) })
  const { refusal } = await run(kind)
  expect(refusal).toBe('Not enough funds. Check your balance and fees.')
  expect(create).not.toHaveBeenCalled()
  expect(sign).not.toHaveBeenCalled()
  expect(live).not.toHaveBeenCalled()
  expect(http).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps conflicting evidence from fee preparation under review without a retry', async () => {
  const error = Object.assign(new WERR_INSUFFICIENT_FUNDS(108302, 1), { txid: 'ab'.repeat(32) })
  const { create, sign, run } = await fixture(hosted, 'never', { at: 2, error })
  expect((await run('send')).refusal).toBeUndefined()
  expect(create).not.toHaveBeenCalled()
  expect(sign).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

// Exercise the hosted sender twice against synthetic wallet sessions. A fee
// notice must use the wallet that funded its transaction and never authorize
// another payment, even if the relay rejects that notice.
it('keeps each hosted fee notice with its funding session and the original payment', async () => {
  const { live, http, create, sign, send, renewSession } = await fixture(hosted, 'never')
  live.mockResolvedValue({ status: 'success', messageId: 'fixture' })
  http.mockRejectedValue(new Error('Notice declined by fixture relay'))
  await send(5000)
  renewSession()
  await send(7000)
  expect(create).toHaveBeenCalledTimes(2)
  expect(sign).toHaveBeenCalledTimes(2)
  expect(live).toHaveBeenCalledTimes(2)
  expect(http).toHaveBeenCalledTimes(2)
  // On first identity lookup only the second funding session is still valid.
  const [previous, current] = http.mock.contexts
  if (!(previous instanceof MessageBoxClient && current instanceof MessageBoxClient)) throw new Error('Missing notice clients')
  await expect(previous.getIdentityKey()).rejects.toThrow()
  await expect(current.getIdentityKey()).resolves.toBe(first)
  const ids = new Set<string>()
  for (const [index, [notice]] of http.mock.calls.entries()) {
    const [delivery] = live.mock.calls[index]
    expect(delivery.recipient).toBe(second)
    expect(notice.recipient).not.toBe(delivery.recipient)
    expect(delivery.maximumPayment).toBe(0)
    expect(notice.maximumPayment).toBe(0)
    const paymentToken = decodePeerPayBody(delivery.body)
    const feeToken = decodePeerPayBody(notice.body)
    expect(paymentToken).toMatchObject({ amount: [5000, 7000][index], outputIndex: 0 })
    expect(feeToken).toMatchObject({ amount: 103301, outputIndex: 1 })
    expect(feeToken.transaction).toEqual(paymentToken.transaction)
    ids.add(Transaction.fromAtomicBEEF(paymentToken.transaction).id('hex'))
  }
  expect(ids.size).toBe(2)
})
