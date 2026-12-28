import { expect, it, vi } from 'vitest'
import { LockingScript, Transaction, UnlockingScript, type WalletInterface, type CreateActionArgs } from '@bsv/sdk'
import { CompatiblePeerPayClient } from './CompatiblePeerPayClient'

// Real SDK output binding and PeerPay envelope creation. The fixture's unfunded
// synthetic wallet and relay cannot sign, send or broadcast an actual payment.
const recipient = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const destination = 'https://inbox.invalid'
function sandbox() {
  let template: Transaction
  const wallet = {
    createHmac: vi.fn(async () => ({ hmac: Array(32).fill(7) })),
    getPublicKey: vi.fn(async () => ({ publicKey: recipient })),
    createAction: vi.fn(async (args: CreateActionArgs) => {
      const source = new Transaction()
      source.addOutput({ satoshis: 5001, lockingScript: LockingScript.fromHex('51') })
      template = new Transaction()
      template.addInput({
        sourceTransaction: source, sourceOutputIndex: 0, unlockingScript: UnlockingScript.fromHex('51')
      })
      for (const output of args.outputs ?? []) {
        template.addOutput({ satoshis: output.satoshis, lockingScript: LockingScript.fromHex(output.lockingScript) })
      }
      return { signableTransaction: { reference: 'AQ==', tx: template.toAtomicBEEF() } }
    }),
    signAction: vi.fn(async () => ({ tx: template.toAtomicBEEF(), txid: template.id('hex') })),
    abortAction: vi.fn(async () => ({ aborted: true }))
  }
  const client = new CompatiblePeerPayClient({ walletClient: wallet as unknown as WalletInterface, messageBoxHost: destination })
  const delivery = vi.spyOn(client, 'sendLiveMessage').mockRejectedValue(new Error('lost response'))
  return { client, delivery, wallet }
}

it('preserves the unknown outcome when delivery loses its response after signing', async () => {
  const { client, delivery, wallet } = sandbox()
  await expect(client.sendLivePayment({ recipient, amount: 5000 }, destination)).rejects.toThrow('lost response')
  expect(wallet.createAction).toHaveBeenCalledTimes(1)
  expect(wallet.signAction).toHaveBeenCalledTimes(1)
  expect(delivery).toHaveBeenCalledTimes(1)
  expect(wallet.abortAction).not.toHaveBeenCalled()
})

it('reports the exact creation stage on explicit wallet refusal without signing or delivering', async () => {
  const { client, delivery, wallet } = sandbox()
  wallet.createAction.mockRejectedValueOnce({ code: 'WERR_UNAUTHORIZED' })
  await expect(client.sendLivePayment({ recipient, amount: 5000 }, destination)).rejects.toMatchObject({
    name: 'PeerPaySettlementError', stage: 'wallet-create', code: 'brc29.build_failed', walletCode: 'WERR_UNAUTHORIZED'
  })
  expect(wallet.signAction).not.toHaveBeenCalled()
  expect(delivery).not.toHaveBeenCalled()
})
