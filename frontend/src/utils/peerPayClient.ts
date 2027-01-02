import { CompatiblePeerPayClient } from './CompatiblePeerPayClient'
import constants from './constants'
import { Hash, Utils, WalletClient, WERR_INSUFFICIENT_FUNDS, type WalletInterface } from '@bsv/sdk'
import type { IncomingPayment, PaymentParams } from '@bsv/message-box-client'
import { withPortableCreateActionResults } from './walletCompatibility'
import { paymentTransport } from './reviewedTransport'
import { platformCharge } from './paymentCosts'
import { hasCredit } from './walletCredit'
import { AlreadyReceived, CreditCheckFailed, InboxUnavailable, insufficientFunds, SendUnavailable, WalletNetworkError } from './paymentReview'

const client = new WalletClient()
const wallet = withPortableCreateActionResults(client)
let operationWallet: WalletInterface | undefined
let operationBusy = false
class WalletSessionUnavailable extends WalletNetworkError {}

// Keep the relay instance and its envelope bindings while its authentication
// uses the same provider-scoped profile as the payment being reviewed.
const connectedWallet = new Proxy(wallet, {
  get(target, name) {
    const current = operationWallet ?? target
    const value = Reflect.get(current, name)
    return typeof value === 'function' ? value.bind(current) : value
  }
})

const staging = constants.networkPreset === 'teratestnet'
const pinnedRelay = staging ? constants.messageboxURL : undefined
const ttnCheckpoint = '0000000091e740059e6b2fa8f44fb2f1c71a05ab16e54ed5d65a139c98c8ec45'

async function bindReviewedWallet(identityKey: string, selected = client): Promise<WalletInterface> {
  const bind = Reflect.get(selected, 'bindSession')
  const unsupported = 'Open an updated wallet, reconnect, and review this payment again. Your wallet needs support for keeping a payment on the profile you approve.'
  if (typeof bind !== 'function') throw new WalletNetworkError(unsupported)
  try {
    const scoped = await Reflect.apply(bind, selected, [{ identityKey, network: staging ? 'testnet' : 'mainnet' }]) as WalletInterface
    // TTN and ordinary testnet share a name. Check the frozen scoped profile.
    await checkWalletNetwork(scoped)
    return withPortableCreateActionResults(scoped)
  } catch (error) {
    if (error instanceof WalletNetworkError) throw error
    const missing = error != null && typeof error === 'object' && Reflect.get(error, 'code') === 'WALLET_SESSION_UNSUPPORTED'
    throw new WalletNetworkError(missing ? unsupported : 'Your wallet profile changed or could not be verified. Reconnect and review this payment again.')
  }
}

// Both TTN and ordinary testnet report 'testnet'. Only staging asks the
// wallet for a public, historical TTN header. Never fall back to production.
async function checkWalletNetwork(current: WalletInterface = connectedWallet) {
  try {
    const { network } = await current.getNetwork({})
    if (!staging) {
      if (network !== 'mainnet') throw new WalletNetworkError('Switch to your mainnet wallet and reconnect.')
      return 'main' as const
    }
    const mismatch = 'Switch to your Terra test wallet and reconnect.'
    if (network !== 'testnet') throw new WalletNetworkError(mismatch)
    const { header } = await current.getHeaderForHeight({ height: 44000 })
    if (!/^[0-9a-f]{160}$/i.test(header)) throw new Error('Header unavailable')
    if (Utils.toHex(Hash.hash256(Utils.toArray(header, 'hex')).reverse()) !== ttnCheckpoint) {
      throw new WalletNetworkError(mismatch)
    }
    return 'ttn' as const
  } catch (error) {
    if (error instanceof WalletNetworkError) throw error
    if (error != null && typeof error === 'object' && Reflect.get(error, 'code') === 'WALLET_SESSION_CHANGED') {
      throw new WalletSessionUnavailable(staging
        ? 'Wallet profile or network changed. Reconnect to your Terra test wallet and review this payment again.'
        : 'Wallet profile or network changed. Reconnect to your mainnet wallet and review this payment again.')
    }
    throw new WalletNetworkError('Couldn’t verify the wallet network. Check your connection and try again.')
  }
}

// The inbox keeps the connected identity. A same-network profile change
// must also stop a return between accepting the credit and funding the refund.
async function checkWalletForPayment(reviewed?: string) {
  await checkWalletNetwork()
  try {
    const connected = reviewed ?? await peerPayClient.getIdentityKey()
    const { publicKey } = await connectedWallet.getPublicKey({ identityKey: true })
    if (publicKey.toLowerCase() !== connected.toLowerCase()) {
      throw new WalletNetworkError('Wallet profile changed. Reload PeerPay to use the current profile.')
    }
    // Identity reads also yield. A network switch during that request must
    // stop before the next wallet operation.
    await checkWalletNetwork()
    return publicKey
  } catch (error) {
    if (error instanceof WalletNetworkError) throw error
    if (error != null && typeof error === 'object' && Reflect.get(error, 'code') === 'WALLET_SESSION_CHANGED') {
      throw new WalletSessionUnavailable('Wallet profile changed or its connection expired. Reconnect and review this payment again.')
    }
    throw new WalletNetworkError('Couldn’t verify your wallet profile. Reconnect and try again.')
  }
}

// Keep the exact SDK object and its fresh authenticated lookup on acceptance.
type ReceiveReview = { identity: string; started: boolean; credited?: boolean; renewed?: boolean; failure?: Error }
let receiving: ReceiveReview | undefined
let receiveBusy = false

async function verifyReceive(review: ReceiveReview) {
  if (review.failure) throw review.failure
  try {
    await checkWalletForPayment(review.identity)
  } catch (error) {
    // Keep a confirmed import known if its session expired during the reply.
    // Rebinding the original profile permits verification and acknowledgement.
    // It never permits another import or an outgoing wallet action.
    if (review.credited && !review.renewed && error instanceof WalletSessionUnavailable) {
      review.renewed = true
      try {
        operationWallet = await bindReviewedWallet(review.identity)
        await checkWalletForPayment(review.identity)
        return
      } catch { /* Preserve the original payment's recovery state. */ }
    }
    review.failure = review.started
      ? new Error('Check the original wallet for this payment. It may already be received.')
      : error instanceof Error ? error : new WalletNetworkError('Couldn’t verify your wallet profile.')
    throw review.failure
  }
}

const receivingWallet = new Proxy(connectedWallet, {
  get(target, name) {
    if (name === 'internalizeAction') return async (...args: Parameters<WalletInterface['internalizeAction']>) => {
      const review = receiving
      if (!review) throw new Error('Review this payment again before accepting it.')
      await verifyReceive(review)
      if (review.credited) throw new Error('This payment is already received. Check the original wallet before another action.')
      review.started = true
      let result
      try { result = await target.internalizeAction(...args) }
      catch (error) {
        if (error != null && typeof error === 'object' && Reflect.get(error, 'code') === 'WALLET_SESSION_CHANGED') {
          review.started = false
          review.failure = new WalletNetworkError('Wallet profile changed. Reconnect and review this payment again.')
        }
        throw error
      }
      if (result?.accepted === true) review.credited = true
      await verifyReceive(review)
      return result
    }
    const value = Reflect.get(target, name)
    if (typeof value !== 'function') return value
    return async (...args: unknown[]) => {
      try { return await Reflect.apply(value, target, args) }
      catch (error) {
        const review = receiving
        if (review && error != null && typeof error === 'object' && Reflect.get(error, 'code') === 'WALLET_SESSION_CHANGED') {
          review.failure = review.started ? new Error('Check the original wallet for this payment. It may already be received.')
            : new WalletNetworkError('Wallet profile changed. Reconnect and review this payment again.')
        }
        throw error
      }
    }
  }
})

class AppPeerPayClient extends CompatiblePeerPayClient {
  override readonly receiptNetwork = checkWalletNetwork

  // Only a user action checks history. A local completion marker is never
  // authority to remove an inbox entry, import money or initiate a return.
  private async reconcile(payment: IncomingPayment, checkOnly: boolean) {
    const review = receiving
    if (!review) throw new CreditCheckFailed()
    await verifyReceive(review)
    const network = await checkWalletNetwork()
    const recipient = review.identity
    try {
      if (!checkOnly && !await this.readCredit(payment)) {
        await verifyReceive(review)
        return false
      }
      // The SDK re-reads the same authenticated revision, verifies the
      // sender-derived script and checks the identity again before cleanup.
      await this.acknowledgeCreditedPayment(payment, network, async credit => {
        if (credit.recipient !== recipient || credit.network !== network || !await this.readCredit(payment)) {
          return []
        }
        return [credit]
      })
      await verifyReceive(review)
      return true
    } catch (error) {
      if (receiving?.failure) throw receiving.failure
      if (error instanceof WalletNetworkError) throw error
      throw new CreditCheckFailed()
    }
  }

  async clearReceivedNotice(payment: IncomingPayment) {
    await this.withReceive(() => this.reconcile(payment, true))
  }

  private async readCredit(payment: IncomingPayment) {
    const review = receiving
    if (!review) throw new CreditCheckFailed()
    await verifyReceive(review)
    const exists = await hasCredit(receivingWallet, payment)
    await verifyReceive(review)
    return exists
  }

  override async acceptPayment(payment: IncomingPayment) {
    return this.withReceive(async () => {
      if (await this.reconcile(payment, false)) throw new AlreadyReceived()
      return await super.acceptPayment(payment)
    })
  }

  private async withReceive<T>(operation: () => Promise<T>): Promise<T> {
    // The SDK keeps the original object's relay binding on this instance.
    // Serialize receives so separate payment approvals cannot share context.
    if (receiveBusy || operationBusy) throw new WalletNetworkError('A payment is already being checked. Wait for its result, then try again.')
    receiveBusy = true
    operationBusy = true
    let review: ReceiveReview | undefined
    try {
      review = { identity: await checkWalletForPayment(), started: false }
      operationWallet = await bindReviewedWallet(review.identity)
      receiving = review
      const result = await operation()
      await verifyReceive(review)
      return result
    } catch (error) {
      // The SDK translates wallet errors and catches acknowledgment errors.
      // Preserve the first identity failure and any uncertain wallet write.
      throw review?.failure ?? error
    } finally {
      receiving = undefined
      operationWallet = undefined
      receiveBusy = false
      operationBusy = false
    }
  }

  override async acknowledgeInboxMessage(...args: Parameters<CompatiblePeerPayClient['acknowledgeInboxMessage']>) {
    if (receiving) { await verifyReceive(receiving); receiving.started = true }
    return super.acknowledgeInboxMessage(...args)
  }

  override async acknowledgeMessage(...args: Parameters<CompatiblePeerPayClient['acknowledgeMessage']>) {
    if (receiving) { await verifyReceive(receiving); receiving.started = true }
    return super.acknowledgeMessage(...args)
  }
}

export const peerPayClient = new AppPeerPayClient({
  messageBoxHost: constants.messageboxURL, networkPreset: constants.networkPreset,
  walletClient: receivingWallet, enableLogging: false, currentNetwork: checkWalletNetwork
})

// Pin the quoted inbox to this payment. A quote permits no extra fee and
// isn't proof of delivery. Never treat a later transport error as a refusal.
async function checkedInbox(recipient: string) {
  const reviewed = await checkWalletForPayment()
  const host = await peerPayClient.preflightPayment(recipient, pinnedRelay).catch(() => {
    throw new InboxUnavailable()
  })
  await checkWalletForPayment(reviewed)
  return { host, reviewed }
}

// BasicBRC29 keeps string wallet codes. CWI sends numbers and a bundled
// HTTP client can shorten the name of the insufficient-funds error class.
// Only translate a known refusal before signing or any earlier proposal.
function proposalError(error: object): object {
  const own = (key: string) => Object.getOwnPropertyDescriptor(error, key)
  const code = own('code')?.value
  const flag = own('permissionDenied')
  const name = own('name')
  const fields = ['message', 'name', 'stack', 'line', 'column', 'sourceURL', 'code']
  const only = (...extra: string[]) => Reflect.ownKeys(error).every(key =>
    typeof key === 'string' && (fields.includes(key) || extra.includes(key)))
  const plain = Object.getPrototypeOf(error) === Error.prototype && (!name || name.value === 'Error')
  if (code === 'WALLET_SESSION_CHANGED') {
    if (!only() || (name && name.value !== 'Error' && name.value !== 'WalletSessionError')) {
      return new Error('Check the original wallet for this payment.')
    }
    return error
  }
  if (code === 7 || name?.value === 'WERR_INSUFFICIENT_FUNDS' || code === 'WERR_INSUFFICIENT_FUNDS') {
    const total = own('totalSatoshisNeeded')?.value
    const more = own('moreSatoshisNeeded')?.value
    const knownName = name?.value === 'WERR_INSUFFICIENT_FUNDS' ||
      (typeof name?.value === 'string' && /^[a-zA-Z_$][a-zA-Z_$0-9]{0,3}$/.test(name.value))
    const typed = knownName && error instanceof WERR_INSUFFICIENT_FUNDS && code === 7 && own('isError')?.value === true &&
      only('isError', 'totalSatoshisNeeded', 'moreSatoshisNeeded') &&
      Number.isSafeInteger(total) && Number.isSafeInteger(more) && more > 0 && more <= total && total <= 21e14
    if (typed || (plain && only() && (code === 7 || code === 'WERR_INSUFFICIENT_FUNDS'))) {
      return Object.assign(new Error('Not enough funds.'), { code: 'WERR_INSUFFICIENT_FUNDS' })
    }
    // Mixed evidence must not fall back to the SDK's name-only classification.
    return new Error('Check the original wallet for this payment.')
  }
  if (plain && only('permissionDenied') &&
      ((code === 'ERR_PERMISSION_DENIED' && !flag) || (code === 1 && flag?.value === true))) {
    return Object.assign(new Error('Payment not approved by your wallet.'), { code: 'WERR_UNAUTHORIZED' })
  }
  if (code === 'WERR_UNAUTHORIZED' || name?.value === 'WERR_UNAUTHORIZED') {
    if (!only('isError') || (own('code') && code !== 'WERR_UNAUTHORIZED') ||
        (name && name.value !== 'Error' && name.value !== 'WERR_UNAUTHORIZED')) {
      return new Error('Check the original wallet for this payment.')
    }
  }
  return error
}

// Discovery, key derivation and hosted fee preparation all yield before
// funding. Recheck the connected profile at each wallet boundary and keep
// the decision local to this attempt, even when a send overlaps a return.
async function withReviewedWallet(
  reviewed: string,
  submit: (sender: CompatiblePeerPayClient, funding: WalletInterface) => Promise<void>
) {
  if (operationBusy) throw new WalletNetworkError('A payment is already being checked. Wait for its result, then try again.')
  operationBusy = true
  let requested = false
  let blocked: WalletNetworkError | undefined

  function classify(error: object, preparation = false) {
    const failure = proposalError(error)
    const code = Object.getOwnPropertyDescriptor(failure, 'code')?.value
    if (code === 'WALLET_SESSION_CHANGED') {
      blocked = new WalletNetworkError('Wallet profile changed. Reconnect and review this payment again.')
    } else if (preparation && code === 'WERR_INSUFFICIENT_FUNDS') {
      blocked = new WalletNetworkError(insufficientFunds)
    }
    return failure
  }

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

  let scoped: WalletInterface
  try {
    scoped = await bindReviewedWallet(reviewed, paymentTransport(client))
    operationWallet = scoped
  } catch (error) {
    operationBusy = false
    throw error
  }
  const funding = new Proxy(scoped, {
    get(target, name) {
      if (name === 'createAction' || name === 'signAction' || name === 'abortAction') {
        const method = target[name]
        return async (...args: Parameters<typeof method>) => {
          await verify()
          const firstCreate = !requested && name === 'createAction'
          const options = firstCreate && 'description' in args[0] ? args[0].options : undefined
          const unsigned = options?.signAndProcess === false && options.returnTXIDOnly === false && options.sendWith === undefined
          requested = true
          try { return await Reflect.apply(method, target, args) }
          catch (error) {
            if (firstCreate && unsigned && error != null && typeof error === 'object') {
              throw classify(error)
            }
            throw error
          }
        }
      }
      const value = Reflect.get(target, name)
      if (typeof value !== 'function') return value
      return async (...args: unknown[]) => {
        try { return await Reflect.apply(value, target, args) }
        catch (error) {
          if (!requested && error != null && typeof error === 'object') {
            throw classify(error, name === 'getPublicKey' || name === 'createHmac')
          }
          throw error
        }
      }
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
  } finally {
    operationWallet = undefined
    operationBusy = false
  }
}

export async function sendReturn({ recipient, amount }: PaymentParams) {
  const { host, reviewed } = await checkedInbox(recipient)
  return withReviewedWallet(reviewed, sender => sender.sendPayment({ recipient, amount }, host))
}

export async function sendPayment({ recipient, amount }: PaymentParams) {
  const hosted = platformCharge && await import('./hostedSender').catch(() => {
    throw new SendUnavailable()
  })
  const { host, reviewed } = await checkedInbox(recipient)
  if (!hosted) return withReviewedWallet(reviewed, sender => sender.sendLivePayment({ recipient, amount }, host))
  return withReviewedWallet(reviewed, (sender, funding) => hosted.sendHostedPayment({ recipient, amount }, funding, sender, host))
}
