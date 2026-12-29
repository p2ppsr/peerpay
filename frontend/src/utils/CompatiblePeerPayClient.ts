import {
  PeerPayClient, STANDARD_PAYMENT_MESSAGEBOX, decodePeerPayBody,
  type IncomingPaymentPageOptions, type PeerMessage
} from '@bsv/message-box-client'
import { normalizePaymentTransaction } from './paymentTransaction'

// Normalize historical envelopes at the decrypted message boundary, before the SDK records
// its source and again when it rereads the authenticated notice on acceptance.
// Never clone the message itself. Its object identity ties it to its relay.
function normalizeLegacyNotice(message: PeerMessage) {
  try {
    const body = typeof message.body === 'string' ? JSON.parse(message.body) : message.body
    const bytes = decodePeerPayBody(body).transaction
    const normalized = normalizePaymentTransaction(bytes)
    if (normalized.format === 'legacy-converted') {
      message.body = { ...body, transaction: normalized.transaction }
    }
  } catch {
    // Keep malformed notices intact for the normal parser and validation.
  }
}

export class CompatiblePeerPayClient extends PeerPayClient {
  // Scope local display receipts to this wallet. BRC-100 exposes both test
  // chains as testnet. Use the same explicit chain reader as the SDK if set.
  readonly receiptNetwork: () => Promise<string>

  constructor(options: ConstructorParameters<typeof PeerPayClient>[0]) {
    super(options)
    this.receiptNetwork = async () => {
      const { network } = await options.walletClient.getNetwork({}, options.originator)
      const chain = await options.currentNetwork?.()
      if (network === 'mainnet' && (chain === undefined || chain === 'main')) return 'main'
      if (network === 'testnet' && (chain === undefined || chain === 'test' || chain === 'ttn')) return chain ?? 'testnet'
      throw new Error('Wallet network unavailable or inconsistent.')
    }
  }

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
