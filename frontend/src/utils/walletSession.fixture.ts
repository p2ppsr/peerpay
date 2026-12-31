import { WalletClient, type WalletInterface } from '@bsv/sdk'
import { vi } from 'vitest'

// Provider atomic-selection fixture. No real wallet, service, or payment.
export function installWalletSession(current: () => { identityKey: string; network: string; generation?: number }) {
  const prototype = WalletClient.prototype
  const original = Object.getOwnPropertyDescriptor(prototype, 'bindSession')
  const bind = vi.fn(async function (this: WalletClient, expected: { identityKey: string; network: string }) {
    const generation = current().generation
    const assertCurrent = () => {
      const state = current()
      if (state.identityKey !== expected.identityKey || state.network !== expected.network || state.generation !== generation) {
        throw Object.assign(new Error('Wallet profile changed.'), { code: 'WALLET_SESSION_CHANGED' })
      }
    }
    assertCurrent()
    return new Proxy(this, {
      get(target, name) {
        const method = Reflect.get(target, name)
        if (typeof method !== 'function') return method
        return (...args: unknown[]) => {
          assertCurrent()
          return Reflect.apply(method, target, args)
        }
      }
    }) as WalletInterface
  })
  Object.defineProperty(prototype, 'bindSession', { configurable: true, writable: true, value: bind })
  return {
    bind,
    restore: () => {
      if (original) Object.defineProperty(prototype, 'bindSession', original)
      else Reflect.deleteProperty(prototype, 'bindSession')
    }
  }
}
