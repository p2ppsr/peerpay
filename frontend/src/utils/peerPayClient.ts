import { CompatiblePeerPayClient } from './CompatiblePeerPayClient'
import constants from './constants'
import { WalletClient } from '@bsv/sdk'
import type { PaymentParams } from '@bsv/message-box-client'
import { withPortableCreateActionResults } from './walletCompatibility'
import { platformCharge } from './paymentCosts'
import { SendUnavailable } from './paymentReview'

const wallet = withPortableCreateActionResults(new WalletClient())

// Inbox, credits and returns always use the plain wallet, even during a send.
export const peerPayClient = new CompatiblePeerPayClient({
  messageBoxHost: constants.messageboxURL, walletClient: wallet, enableLogging: false
})
export const sendReturn = (payment: PaymentParams) => peerPayClient.sendPayment(payment)

export async function sendPayment(payment: PaymentParams) {
  if (!platformCharge) return peerPayClient.sendLivePayment(payment)
  // A module load failure precedes any wallet call. Never fall back to a different price.
  const { sendHostedPayment } = await import('./hostedSender').catch(() => {
    throw new SendUnavailable()
  })
  return sendHostedPayment(payment, wallet, peerPayClient)
}
