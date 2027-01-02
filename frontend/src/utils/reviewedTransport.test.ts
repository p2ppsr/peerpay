import { HTTPWalletJSON, HTTPWalletWire, WalletClient, WalletWireTransceiver } from '@bsv/sdk'
import { expect, it } from 'vitest'
import { paymentTransport } from './reviewedTransport'

const identityKey = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const txid = 'ab'.repeat(32)
const origin = 'peerpay.example'
const sessionToken = 'c'.repeat(64)
const low = { code: 7, isError: true, totalSatoshisNeeded: 12, moreSatoshisNeeded: 1 }
const denied = { code: 'ERR_PERMISSION_DENIED', name: 'Error', message: 'Denied' }
const changed = { code: 'WALLET_SESSION_CHANGED' }

// SDK binding and error reconstruction, without a real wallet or payment.
for (const route of ['http://localhost:3321', 'https://localhost:2121', 'http://localhost:3301']) {
  it.each([
    ['typed shortfall', 400, low, 7],
    ['plain denial', 400, denied, denied.code],
    ['session expiry', 409, changed, changed.code],
    ['mixed denial', 400, { ...denied, txid }, undefined],
    ['mixed shortfall', 400, { ...low, signableTransaction: { txid } }, undefined],
    ['mixed session expiry', 409, { ...changed, txid }, undefined],
    ['conflicting denial', 400, { ...denied, code: 5, name: 'WERR_UNAUTHORIZED' }, undefined],
    ['conflicting shortfall', 400, { ...low, name: 'WERR_REVIEW_ACTIONS' }, undefined],
    ['invalid name', 400, { ...denied, name: 1 }, undefined],
    ['interruption', 400, { ...denied, walletInterrupted: true }, undefined],
    ['old incomplete shortfall', 400, { code: 7, isError: true }, undefined],
    ['empty reply', 400, null, undefined],
    ['long reply', 400, { ...low, message: 'x'.repeat(16384) }, undefined]
  ] as const)(`keeps the ${route} refusal boundary for %s`, async (_name, status, reply, expected) => {
    const requests: string[] = []
    const sessions: (string | null)[] = []
    const request: typeof fetch = async (url, init) => {
      requests.push(String(url))
      sessions.push(new Headers(init?.headers).get('X-BSV-Wallet-Session'))
      if (requests.length === 1) {
        const body = JSON.parse(String(init?.body))
        return Response.json({ ...body, sessionToken, expiresAt: Date.now() + 30000 })
      }
      return reply === null ? new Response(null, { status }) : Response.json(reply, { status })
    }
    const selected = route.endsWith(':3301')
      ? new WalletWireTransceiver(new HTTPWalletWire(origin, route, request))
      : new HTTPWalletJSON(origin, route, request)
    const client = new WalletClient(selected, origin)
    const session = await paymentTransport(client).bindSession({ identityKey, network: 'mainnet' })
    const error = await session.createAction({
      description: 'Payment review',
      outputs: [{ lockingScript: '51', satoshis: 10, outputDescription: 'Fixture' }],
      options: { signAndProcess: false, returnTXIDOnly: false }
    }).catch(reason => reason)
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe(expected)
    if (expected === undefined) expect(error.name).not.toBe('WERR_UNAUTHORIZED')
    const bridge = route.replace(':3301', ':3321')
    expect(requests).toEqual([bridge + '/walletSession', bridge + '/createAction'])
    expect(sessions).toEqual([null, sessionToken])
    expect(client.substrate).toBe(selected)
    expect((selected instanceof WalletWireTransceiver ? selected.wire as HTTPWalletWire : selected).httpClient).toBe(request)
  })
}

it('leaves discovery alone', () => {
  const client = new WalletClient()
  expect(paymentTransport(client)).toBe(client)
})
