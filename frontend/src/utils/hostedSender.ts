import BabbageGo from '@babbage/go'
import type { WalletInterface } from '@bsv/sdk'
import type { PaymentParams } from '@bsv/message-box-client'
import { CompatiblePeerPayClient } from './CompatiblePeerPayClient'
import constants from './constants'
import { platformCharge } from './paymentCosts'

// Use Go only for the sender's wallet request. Deliver the payment through
// the existing authenticated connection and never open a second listener.
export function sendHostedPayment(
  payment: PaymentParams, wallet: WalletInterface, transport: CompatiblePeerPayClient, host: string
) {
  if (!platformCharge) return transport.sendLivePayment(payment, host)

  class HostedSender extends CompatiblePeerPayClient {
    override sendLiveMessage(...args: Parameters<CompatiblePeerPayClient['sendLiveMessage']>) {
      return transport.sendLiveMessage(...args)
    }
  }
  const sender = new HostedSender({
    messageBoxHost: constants.messageboxURL,
    enableLogging: false,
    walletClient: new BabbageGo(wallet, {
      advanced: { supportMetanetDevelopers: true },
      // PeerPay owns the payment outcome, recovery and any later retry.
      showModal: false,
      hangOnWalletErrors: false
    })
  })
  return sender.sendLivePayment(payment, host)
}
