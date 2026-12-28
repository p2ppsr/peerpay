import { afterEach, expect, it, vi } from 'vitest'
import { LockingScript, Transaction, WalletClient } from '@bsv/sdk'
import { MessageBoxClient } from '@bsv/message-box-client'
import { platformCharge, returnDeduction, subtotal } from './paymentCosts'
import { rejectIncomingPayment } from './paymentCompatibility'
import { peerPayClient } from './peerPayClient'

vi.mock('./constants', () => ({ default: { messageboxURL: 'https://fixture.invalid' } }))
afterEach(() => vi.restoreAllMocks())

// Exercise the app singletons and real SDK. Refuse the unsigned proposals
// at the WalletClient boundary before any signing, network call or transfer.
const recipient = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const relay = 'https://fixture.invalid'
const refused = { name: 'PeerPaySettlementError', stage: 'wallet-create', walletCode: 'WERR_UNAUTHORIZED' }
function fixture() {
  const tx = new Transaction()
  tx.addOutput({ satoshis: 5000, lockingScript: LockingScript.fromHex('51') })
  const payment = {
    messageId: 'notice', sender: recipient,
    token: { amount: 5000, transaction: tx.toAtomicBEEF(), customInstructions: { derivationPrefix: 'AQ==', derivationSuffix: 'Ag==' } }
  }
  vi.spyOn(WalletClient.prototype, 'createHmac').mockResolvedValue({ hmac: Array(32).fill(4) })
  vi.spyOn(WalletClient.prototype, 'getPublicKey').mockResolvedValue({ publicKey: recipient })
  const create = vi.spyOn(WalletClient.prototype, 'createAction').mockRejectedValue({ code: 'WERR_UNAUTHORIZED' })
  const resolve = vi.spyOn(MessageBoxClient.prototype, 'resolveHostForRecipient').mockResolvedValue(relay)
  const credit = vi.spyOn(peerPayClient, 'acceptPayment').mockResolvedValue({ paymentResult: { accepted: true } })
  const normal = () => peerPayClient.sendLivePayment({ recipient, amount: 5000 }, relay)
  const returning = () => rejectIncomingPayment(payment)
  const proposals = () => create.mock.calls.map(([args]) => args.outputs?.map(output => output.satoshis))
  return { create, credit, resolve, normal, returning, payment, proposals }
}

it('matches the displayed outgoing subtotal on the unsigned wallet request', async () => {
  const { create, normal, proposals } = fixture()
  await expect(normal()).rejects.toMatchObject(refused)
  expect(proposals()).toEqual([[5000, platformCharge]])
  const { outputs, options } = create.mock.calls[0][0]
  expect(options?.signAndProcess).toBe(false)
  expect(outputs?.reduce((sum, output) => sum + output.satoshis, 0)).toBe(subtotal(5000))
})

it('credits the source-bound original, then proposes exactly the return with no contribution', async () => {
  const { credit, resolve, returning, payment, proposals } = fixture()
  await expect(returning()).rejects.toMatchObject(refused)
  expect(credit).toHaveBeenCalledOnce()
  expect(credit.mock.calls[0][0]).toBe(payment)
  expect(resolve).toHaveBeenCalledWith(payment.sender)
  expect(proposals()).toEqual([[5000 - returnDeduction]])
})

it('isolates the contribution policy for concurrent sends, returns and a subsequent send', async () => {
  const { normal, returning, proposals } = fixture()
  const results = await Promise.allSettled([normal(), returning()])
  expect(results.every(result => result.status === 'rejected')).toBe(true)
  expect(proposals()).toHaveLength(2)
  expect(proposals()).toContainEqual([5000, platformCharge])
  expect(proposals()).toContainEqual([5000 - returnDeduction])
  await expect(normal()).rejects.toMatchObject(refused)
  expect(proposals().at(-1)).toEqual([5000, platformCharge])
})
