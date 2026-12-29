import { expect, it, vi } from 'vitest'
import type { WalletInterface } from '@bsv/sdk'
import { SatoshiShopClient } from 'satoshi-shop-client'

// The funding modal in @babbage/go uses this CommonJS client. Keep its SDK
// boundary exercised without a card, wallet service, remote quote or transfer.
it.each([true, false])('acknowledges a funding purchase only after positive wallet confirmation (%s)', async accepted => {
  const identity = '02' + '11'.repeat(32)
  const sender = '03' + '22'.repeat(32)
  const wallet = {
    getPublicKey: vi.fn().mockResolvedValue({ publicKey: identity }),
    internalizeAction: vi.fn().mockResolvedValue({ accepted })
  }
  const shop = new SatoshiShopClient(wallet as unknown as WalletInterface, 'https://shop.invalid')
  const requests: string[] = []
  const reference = 'synthetic'
  const replies: Record<string, unknown> = {
    startShopping: { quoteId: 1 },
    initiateBuy: { reference },
    completeBuy: {
      status: 'bitcoin-payment-processed', reference, tx: '00aaff',
      derivationPrefix: 'AQ==', derivationSuffix: 'Ag==', senderIdentityKey: sender
    },
    acknowledgeBuy: { acknowledged: true }
  }
  const fetch = vi.spyOn(shop['authClient'], 'fetch').mockImplementation(async (_url, init) => {
    const { method, params } = JSON.parse(String((init as RequestInit).body))
    expect(params[0]).toBe(identity)
    requests.push(method)
    return Response.json({ result: replies[method] })
  })
  const quote = await shop.startShopping({})
  if (quote.quoteId === undefined) throw new Error('Missing quote')
  const buy = await shop.initiateBuy({ numberOfSatoshis: 100, quoteId: quote.quoteId, customerAcceptsPaymentTerms: 'fixture' })
  const result = await shop.completeBuy({ reference: buy.reference })
  expect(wallet.getPublicKey).toHaveBeenCalledTimes(1)
  expect(wallet.internalizeAction).toHaveBeenCalledTimes(1)
  expect(wallet.internalizeAction).toHaveBeenCalledWith({
    tx: [0, 170, 255],
    outputs: [{
      outputIndex: 0, protocol: 'wallet payment',
      paymentRemittance: { derivationPrefix: 'AQ==', derivationSuffix: 'Ag==', senderIdentityKey: sender }
    }],
    description: 'satoshi shop purchase'
  })
  expect(requests).toEqual(['startShopping', 'initiateBuy', 'completeBuy', ...(accepted ? ['acknowledgeBuy'] : [])])
  expect(result.status).toBe(accepted ? 'bitcoin-payment-acknowledged' : 'bitcoin-payment-processed')
  fetch.mockRestore()
})
