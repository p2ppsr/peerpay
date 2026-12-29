import { CompatiblePeerPayClient } from './CompatiblePeerPayClient'
import constants from './constants'
import { Hash, Utils, WalletClient } from '@bsv/sdk'
import type { IncomingPayment, PaymentParams } from '@bsv/message-box-client'
import { withPortableCreateActionResults } from './walletCompatibility'
import { platformCharge } from './paymentCosts'
import { SendUnavailable, WalletNetworkError } from './paymentReview'

const wallet = withPortableCreateActionResults(new WalletClient())

const staging = constants.networkPreset === 'teratestnet'
const pinnedRelay = staging ? constants.messageboxURL : undefined
const ttnCheckpoint = '0000000091e740059e6b2fa8f44fb2f1c71a05ab16e54ed5d65a139c98c8ec45'

// Both TTN and ordinary testnet report 'testnet'. Only staging asks the
// wallet for a public, historical TTN header. Never fall back to production.
async function checkWalletNetwork() {
  try {
    const { network } = await wallet.getNetwork({})
    if (!staging) {
      if (network !== 'mainnet') throw new WalletNetworkError('Switch to your mainnet wallet and reconnect.')
      return 'main' as const
    }
    const mismatch = 'Switch to your Terra test wallet and reconnect.'
    if (network !== 'testnet') throw new WalletNetworkError(mismatch)
    const { header } = await wallet.getHeaderForHeight({ height: 44000 })
    if (!/^[0-9a-f]{160}$/i.test(header)) throw new Error('Header unavailable')
    if (Utils.toHex(Hash.hash256(Utils.toArray(header, 'hex')).reverse()) !== ttnCheckpoint) {
      throw new WalletNetworkError(mismatch)
    }
    return 'ttn' as const
  } catch (error) {
    if (error instanceof WalletNetworkError) throw error
    throw new WalletNetworkError('Couldn’t verify the wallet network. Check your connection and try again.')
  }
}

// The inbox keeps the connected identity. A same-network profile change
// must also stop a return between accepting the credit and funding the refund.
async function checkWalletForPayment() {
  await checkWalletNetwork()
  try {
    const connected = await peerPayClient.getIdentityKey()
    const { publicKey } = await wallet.getPublicKey({ identityKey: true })
    if (publicKey.toLowerCase() !== connected.toLowerCase()) {
      throw new WalletNetworkError('Wallet profile changed. Reload PeerPay to use the current profile.')
    }
  } catch (error) {
    if (error instanceof WalletNetworkError) throw error
    throw new WalletNetworkError('Couldn’t verify your wallet profile. Reconnect and try again.')
  }
}

// Keep the exact SDK object and its fresh authenticated lookup on acceptance.
class AppPeerPayClient extends CompatiblePeerPayClient {
  override readonly receiptNetwork = checkWalletNetwork

  override async acceptPayment(payment: IncomingPayment) {
    await checkWalletForPayment()
    return super.acceptPayment(payment)
  }
}

export const peerPayClient = new AppPeerPayClient({
  messageBoxHost: constants.messageboxURL, networkPreset: constants.networkPreset,
  walletClient: wallet, enableLogging: false
})

export async function sendReturn(payment: PaymentParams) {
  await checkWalletForPayment()
  return peerPayClient.sendPayment(payment, pinnedRelay)
}

export async function sendPayment(payment: PaymentParams) {
  await checkWalletForPayment()
  if (!platformCharge) return peerPayClient.sendLivePayment(payment, pinnedRelay)
  // A module load failure precedes any wallet call. Never fall back to a different price.
  const { sendHostedPayment } = await import('./hostedSender').catch(() => {
    throw new SendUnavailable()
  })
  return sendHostedPayment(payment, wallet, peerPayClient)
}
