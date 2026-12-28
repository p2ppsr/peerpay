// Read the document origin once. A relay, referrer, URL suffix, or a cloned
// starter must never opt a sender into the hosted app's contribution.
const official = new Set([
  'https://peerpay.metanet.app',
  'https://frontend.f1dc9a42ebab03915c809881f75d7e09.projects.babbage.systems'
])
const hosted = globalThis.location?.protocol === 'https:' &&
  globalThis.origin === globalThis.location.origin && official.has(globalThis.origin)

// @babbage/go documents but does not export its contribution. ActualFee.test.ts
// compares the displayed policy with the real unsigned wallet outputs.
export const platformCharge = hosted ? 103_301 : 0
export const returnDeduction = 1_000
export const subtotal = (amount: number) => amount + platformCharge
export const canReturn = (amount: number) => Number.isSafeInteger(amount) && amount - returnDeduction >= 1_000
