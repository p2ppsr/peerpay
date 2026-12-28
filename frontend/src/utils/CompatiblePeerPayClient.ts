import { PeerPayClient, STANDARD_PAYMENT_MESSAGEBOX } from '@bsv/message-box-client'
import { normalizePaymentTransaction } from './paymentTransaction'

type Notice = Awaited<ReturnType<PeerPayClient['listMessages']>>[number]

// Upgrade older BEEF at the decrypted message boundary, before the SDK records
// its source and again when it rereads the authenticated notice on acceptance.
// Never clone the message itself. Its object identity ties it to its relay.
function normalizeLegacyNotice(message: Notice) {
  try {
    const body = typeof message.body === 'string' ? JSON.parse(message.body) : message.body
    const bytes = body?.transaction
    // BEEF v1/v2 only. Atomic BEEF and modern encoded bodies take the SDK path.
    if (!bytes || (bytes[0] !== 1 && bytes[0] !== 2) ||
        bytes[1] !== 0 || bytes[2] !== 0xbe || bytes[3] !== 0xef) return
    const { transaction } = normalizePaymentTransaction(bytes)
    message.body = { ...body, transaction }
  } catch {
    // Keep malformed notices intact for the normal parser and validation.
  }
}

export class CompatiblePeerPayClient extends PeerPayClient {
  override async listMessages(args: Parameters<PeerPayClient['listMessages']>[0]) {
    if (args.messageBox !== STANDARD_PAYMENT_MESSAGEBOX) return super.listMessages(args)
    // Loading the inbox must never implicitly accept a separate envelope payment.
    const messages = await super.listMessages({ ...args, acceptPayments: false })
    messages.forEach(normalizeLegacyNotice)
    return messages
  }

  override async listMessagesLite(args: Parameters<PeerPayClient['listMessagesLite']>[0]) {
    const messages = await super.listMessagesLite(args)
    if (args.messageBox === STANDARD_PAYMENT_MESSAGEBOX) messages.forEach(normalizeLegacyNotice)
    return messages
  }

  override async listenForLiveMessages(args: Parameters<PeerPayClient['listenForLiveMessages']>[0]) {
    if (args.messageBox !== STANDARD_PAYMENT_MESSAGEBOX) return super.listenForLiveMessages(args)
    return super.listenForLiveMessages({
      ...args,
      onMessage(message) {
        normalizeLegacyNotice(message)
        args.onMessage(message)
      }
    })
  }
}
