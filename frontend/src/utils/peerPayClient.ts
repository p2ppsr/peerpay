import { CompatiblePeerPayClient } from './CompatiblePeerPayClient'
import BabbageGo from '@babbage/go'
import constants from './constants'
import { WalletClient } from '@bsv/sdk'
import { withPortableCreateActionResults } from './walletCompatibility'

const babbageGo = new BabbageGo(withPortableCreateActionResults(new WalletClient()), {
  walletUnavailable: {
    title: 'Instant, secure payments.'
  }
})

const peerPayClient = new CompatiblePeerPayClient({
  messageBoxHost: constants.messageboxURL,
  walletClient: babbageGo,
  enableLogging: false
})

export { babbageGo, peerPayClient }
