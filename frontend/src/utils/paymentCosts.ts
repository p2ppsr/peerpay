// The pinned @babbage/go package documents this default but does not export it.
// ActualFee.test.ts checks the real client’s unsigned wallet request against it.
export const platformCharge = 103_301
export const returnDeduction = 1_000
export const subtotal = (amount: number) => amount + platformCharge
export const canReturn = (amount: number) => Number.isSafeInteger(amount) && amount - returnDeduction >= 1_000
