import { CompatiblePeerPayClient } from './CompatiblePeerPayClient'
import constants from './constants'
import { Hash, Utils, WalletClient, type WalletInterface } from '@bsv/sdk'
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
async function checkWalletForPayment(reviewed?: string) {
  await checkWalletNetwork()
  try {
    const connected = reviewed ?? await peerPayClient.getIdentityKey()
    const { publicKey } = await wallet.getPublicKey({ identityKey: true })
    if (publicKey.toLowerCase() !== connected.toLowerCase()) {
      throw new WalletNetworkError('Wallet profile changed. Reload PeerPay to use the current profile.')
    }
    return publicKey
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

// Discovery, key derivation and hosted fee preparation all yield before
// funding. Recheck the connected profile at each wallet boundary and keep
// the decision local to this attempt, even when a send overlaps a return.
async function withReviewedWallet(
  reviewed: string,
  submit: (sender: CompatiblePeerPayClient, funding: WalletInterface) => Promise<void>
) {
  let requested = false
  let blocked: WalletNetworkError | undefined

  async function verify() {
    try {
      await checkWalletForPayment(reviewed)
    } catch (error) {
      // The SDK translates wallet errors. Only a stop before the first
      // wallet request can safely clear the payment review marker.
      if (requested) throw new Error('Check the original wallet for this payment.')
      if (error instanceof WalletNetworkError) blocked = error
      throw error
    }
  }

  const funding = new Proxy(wallet, {
    get(target, name) {
      if (name === 'createAction' || name === 'signAction' || name === 'abortAction') {
        const method = target[name]
        return async (...args: Parameters<typeof method>) => {
          await verify()
          requested = true
          return Reflect.apply(method, target, args)
        }
      }
      return Reflect.get(target, name)
    }
  })

  // Use the original transport. The temporary sender never starts a
  // listener or changes the wallet used by the inbox.
  class Sender extends CompatiblePeerPayClient {
    override async sendMessage(...args: Parameters<CompatiblePeerPayClient['sendMessage']>) {
      await verify()
      return peerPayClient.sendMessage(...args)
    }
    override async sendLiveMessage(...args: Parameters<CompatiblePeerPayClient['sendLiveMessage']>) {
      await verify()
      return peerPayClient.sendLiveMessage(...args)
    }
  }
  const sender = new Sender({
    walletClient: funding, messageBoxHost: constants.messageboxURL,
    networkPreset: constants.networkPreset, enableLogging: false
  })
  try {
    return await submit(sender, funding)
  } catch (error) {
    throw blocked ?? error
  }
}

export async function sendReturn(payment: PaymentParams) {
  const reviewed = await checkWalletForPayment()
  return withReviewedWallet(reviewed, sender => sender.sendPayment(payment, pinnedRelay))
}

export async function sendPayment(payment: PaymentParams) {
  const reviewed = await checkWalletForPayment()
  if (!platformCharge) return withReviewedWallet(reviewed, sender => sender.sendLivePayment(payment, pinnedRelay))
  const { sendHostedPayment } = await import('./hostedSender').catch(() => {
    throw new SendUnavailable()
  })
  return withReviewedWallet(reviewed, (sender, funding) => sendHostedPayment(payment, funding, sender))
}
