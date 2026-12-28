import { afterEach, expect, it, vi } from 'vitest'
import { MessageBoxClient, STANDARD_PAYMENT_MESSAGEBOX } from '@bsv/message-box-client'
import { LockingScript, Transaction, type WalletInterface } from '@bsv/sdk'
import { CompatiblePeerPayClient } from './CompatiblePeerPayClient'

const tx = new Transaction()
tx.addOutput({ satoshis: 5000, lockingScript: LockingScript.fromHex('51') })
const sender = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const relay = 'https://relay.invalid'
const args = { messageBox: STANDARD_PAYMENT_MESSAGEBOX, host: relay }
function notice(transaction: number[]) {
  return {
    sender, messageId: 'example', created_at: '', updated_at: '',
    body: { amount: 5000, transaction, customInstructions: { derivationPrefix: 'AQ==', derivationSuffix: 'Ag==' } }
  }
}
const client = () => new CompatiblePeerPayClient({ walletClient: {} as WalletInterface, messageBoxHost: relay })
afterEach(() => vi.restoreAllMocks())

it('converts the same legacy envelope on authenticated listing and indexed reread before the SDK binds it', async () => {
  const list = vi.spyOn(MessageBoxClient.prototype, 'listMessages').mockResolvedValue([notice(tx.toBEEF())])
  vi.spyOn(MessageBoxClient.prototype, 'listMessagesLite').mockResolvedValue([notice(tx.toBEEF())])
  const sdk = client()
  const [first] = await sdk.listMessages(args)
  const [second] = await sdk.listMessagesLite(args)
  expect(list).toHaveBeenCalledWith({ ...args, acceptPayments: false })
  expect(first.body).toMatchObject({ transaction: tx.toAtomicBEEF() })
  expect(second.body).toEqual(first.body)
})

it('keeps the same transport object, including identity and host, for a live legacy notice', async () => {
  const message = notice(tx.toBEEF())
  vi.spyOn(MessageBoxClient.prototype, 'listenForLiveMessages').mockImplementation(async ({ onMessage }) => onMessage(message))
  const onMessage = vi.fn()
  await client().listenForLiveMessages({ messageBox: args.messageBox, onMessage })
  expect(onMessage.mock.calls[0][0]).toBe(message)
  expect(message.body.transaction).toEqual(tx.toAtomicBEEF())
})

it('leaves atomic bytes and nonpayment inboxes untouched', async () => {
  const current = notice(tx.toAtomicBEEF())
  const other = notice(tx.toBEEF())
  const original = current.body
  const list = vi.spyOn(MessageBoxClient.prototype, 'listMessages').mockResolvedValueOnce([current]).mockResolvedValueOnce([other])
  const sdk = client()
  await sdk.listMessages(args)
  await sdk.listMessages({ messageBox: 'other' })
  expect(current.body).toBe(original)
  expect(other.body.transaction).toEqual(tx.toBEEF())
  expect(list).toHaveBeenLastCalledWith({ messageBox: 'other' })
})
