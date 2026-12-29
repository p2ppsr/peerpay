import {
  PeerPayClient, STANDARD_PAYMENT_MESSAGEBOX, decodePeerPayBody,
  type IncomingPaymentPageOptions, type PeerMessage
} from '@bsv/message-box-client'
import { normalizePaymentTransaction } from './paymentTransaction'

// Upgrade older BEEF at the decrypted message boundary, before the SDK records
// its source and again when it rereads the authenticated notice on acceptance.
// Never clone the message itself. Its object identity ties it to its relay.
function normalizeLegacyNotice(message: PeerMessage) {
  try {
    const body = typeof message.body === 'string' ? JSON.parse(message.body) : message.body
    const raw = body?.transaction
    // The BEEF v1/v2 prefix can arrive as bytes or base64. Validate the full
    // body with the SDK before converting either. Atomic envelopes pass through.
    if (!raw || (typeof raw === 'string' ? !/^(AQ|Ag)C\+7/.test(raw) :
        (raw[0] !== 1 && raw[0] !== 2) || raw[1] !== 0 || raw[2] !== 0xbe || raw[3] !== 0xef)) return
    const bytes = decodePeerPayBody(body).transaction
    const { transaction } = normalizePaymentTransaction(bytes)
    message.body = { ...body, transaction }
  } catch {
    // Keep malformed notices intact for the normal parser and validation.
  }
}

export class CompatiblePeerPayClient extends PeerPayClient {
  protected override async readInboxPage(box: string, args: IncomingPaymentPageOptions) {
    const page = await super.readInboxPage(box, args)
    if (box === STANDARD_PAYMENT_MESSAGEBOX) {
      for (const message of page.messages) if (message) normalizeLegacyNotice(message)
    }
    return page
  }

  // The SDK uses listMessagesLite for the indexed reread of a live notice.
  override async listMessagesLite(args: Parameters<PeerPayClient['listMessagesLite']>[0]) {
    if (args.messageBox !== STANDARD_PAYMENT_MESSAGEBOX || !args.messageId) return super.listMessagesLite(args)
    const { messages } = await this.readInboxPage(args.messageBox, {
      host: args.host, messageId: args.messageId, limit: 2
    })
    return messages.filter(row => row !== null)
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
