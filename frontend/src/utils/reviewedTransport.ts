import { HTTPWalletJSON, HTTPWalletWire, WalletClient, WalletWireTransceiver } from '@bsv/sdk'

// HTTPWalletJSON reconstructs plain and low-funds errors, dropping extra
// fields. Do not treat a reply containing transaction data as a clean
// refusal. Only small, unambiguous refusals can remove a payment review.
async function preserveReview(response: Response): Promise<Response> {
  const unknown = new Error('Check the original wallet for this payment.')
  const reader = response.body?.getReader()
  if (!reader) throw unknown
  const bytes = new Uint8Array(16384)
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (size + value.length > bytes.length) {
      await reader.cancel().catch(() => {})
      throw unknown
    }
    bytes.set(value, size)
    size += value.length
  }
  const body = bytes.slice(0, size)
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw unknown
  const fields = ['code', 'message', 'name']
  if (data.message !== undefined && typeof data.message !== 'string') throw unknown
  if (response.status === 409) {
    if (data.code !== 'WALLET_SESSION_CHANGED' || (data.name !== undefined && data.name !== 'WalletSessionError')) throw unknown
  } else if (data.code === 7) {
    fields.push('isError', 'totalSatoshisNeeded', 'moreSatoshisNeeded')
    if (data.isError !== true || (data.name !== undefined && data.name !== 'WERR_INSUFFICIENT_FUNDS')) throw unknown
  } else {
    const supported = ['ERR_PERMISSION_DENIED', 'WERR_UNAUTHORIZED', 'WERR_INSUFFICIENT_FUNDS']
    if (!supported.includes(data.code) || (data.name !== undefined && data.name !== 'Error' && data.name !== data.code)) throw unknown
  }
  if (Object.keys(data).some(key => !fields.includes(key))) throw unknown

  // The SDK still validates the original bytes, amounts and session status.
  return new Response(body, { status: response.status })
}

// Bind only this payment to the already selected HTTP transport. Keep
// discovery, the inbox, other substrates and the global fetch unchanged.
export function paymentTransport(client: WalletClient): WalletClient {
  const provider = client.substrate instanceof WalletWireTransceiver ? client.substrate.wire : client.substrate
  if (!(provider instanceof HTTPWalletJSON || provider instanceof HTTPWalletWire)) return client
  const request = provider.httpClient.bind(provider)
  const guarded: typeof fetch = async (url, init) => {
    const response = await request(url, init)
    if ((response.status === 400 || response.status === 409) &&
        typeof url === 'string' && /\/(createAction|getPublicKey|createHmac)$/.test(url)) {
      return preserveReview(response)
    }
    return response
  }
  // The SDK pairs a local wire session with its wallet's JSON bridge.
  const scoped = provider instanceof HTTPWalletWire
    ? new WalletWireTransceiver(new HTTPWalletWire(provider.originator, provider.baseUrl, guarded))
    : new HTTPWalletJSON(provider.originator, provider.baseUrl, guarded)
  return new WalletClient(scoped, client.originator)
}
