import { CompatiblePeerPayClient } from './CompatiblePeerPayClient'
import BabbageGo from '@babbage/go'
import constants from './constants'
import { WalletClient } from '@bsv/sdk'
import type { PaymentParams } from '@bsv/message-box-client'
import { withPortableCreateActionResults } from './walletCompatibility'

const wallet = withPortableCreateActionResults(new WalletClient())
const options = {
  messageBoxHost: constants.messageboxURL,
  enableLogging: false
}

const babbageGo = new BabbageGo(wallet, {
  advanced: { supportMetanetDevelopers: true },
  hangOnWalletErrors: false,
  walletUnavailable: {
    title: 'Instant, secure payments.'
  }
})

const peerPayClient = new CompatiblePeerPayClient({ ...options, walletClient: babbageGo })

// Only the outgoing leg of a confirmed return uses this path. Keep the same
// wallet identity and routing without adding a contribution or a funding modal.
// Never toggle the ordinary send client's policy while another call is pending.
const returns = new CompatiblePeerPayClient({ ...options, walletClient: wallet })
const sendReturn = (payment: PaymentParams) => returns.sendPayment(payment)

export { babbageGo, peerPayClient, sendReturn }
