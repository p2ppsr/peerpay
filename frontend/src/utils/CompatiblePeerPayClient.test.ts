import { afterEach, expect, it, vi } from 'vitest'
import { MessageBoxClient, STANDARD_PAYMENT_MESSAGEBOX } from '@bsv/message-box-client'
import { LockingScript, Transaction, type WalletInterface, Utils } from '@bsv/sdk'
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

it.each(['bytes', 'base64'])('converts legacy %s on both the authenticated listing and indexed reread', async encoding => {
  const legacy = notice(tx.toBEEF())
  const body = {
    ...legacy.body,
    transaction: encoding === 'base64' ? Utils.toBase64(legacy.body.transaction) : legacy.body.transaction
  }
  const page = { host: relay, offset: 0, nextOffset: 1, hasMore: false, messages: [{ ...legacy, body }] }
  // Spy only on the protected reader at the SDK boundary.
  type Reader = { readInboxPage: (box: string, opts: object) => Promise<typeof page> }
  const read = vi.spyOn(MessageBoxClient.prototype as unknown as Reader, 'readInboxPage')
    .mockImplementation(async () => structuredClone(page))
  const sdk = client()
  const first = await sdk.listIncomingPaymentsPage({ host: relay })
  const [second] = await sdk.listMessagesLite({ ...args, messageId: legacy.messageId })
  expect(read).toHaveBeenLastCalledWith(args.messageBox, { host: relay, messageId: legacy.messageId, limit: 2 })
  expect(first.payments[0].token.transaction).toEqual(tx.toAtomicBEEF())
  expect(second.body).toMatchObject({ transaction: tx.toAtomicBEEF() })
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
  vi.spyOn(MessageBoxClient.prototype, 'listenForLiveMessages').mockImplementation(async ({ onMessage, messageBox }) => {
    onMessage(messageBox === args.messageBox ? current : other)
  })
  const sdk = client()
  await sdk.listenForLiveMessages({ messageBox: args.messageBox, onMessage: vi.fn() })
  await sdk.listenForLiveMessages({ messageBox: 'other', onMessage: vi.fn() })
  expect(current.body).toBe(original)
  expect(other.body.transaction).toEqual(tx.toBEEF())
})

it.each([
  ['mainnet', undefined, 'main'], ['testnet', undefined, 'testnet'],
  ['testnet', 'test', 'test'], ['testnet', 'ttn', 'ttn'],
  ['mainnet', 'ttn', null], ['testnet', 'main', null]
] as const)('scopes receipts to wallet network %s and optional chain %s', async (network, chain, expected) => {
  const walletClient = { getNetwork: async () => ({ network }) } as unknown as WalletInterface
  const sdk = new CompatiblePeerPayClient({
    walletClient, messageBoxHost: relay, currentNetwork: chain && (async () => chain)
  })
  if (expected) await expect(sdk.receiptNetwork()).resolves.toBe(expected)
  else await expect(sdk.receiptNetwork()).rejects.toThrow('network')
})
