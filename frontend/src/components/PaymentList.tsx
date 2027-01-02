import React, { useEffect, useState } from 'react'
import {
  Alert, List, ListItem, Button, Box, Typography, CircularProgress,
  Dialog, DialogActions, DialogTitle, DialogContent, DialogContentText
} from '@mui/material'
import { Transaction } from '@bsv/sdk'
import type { IncomingPayment } from '@bsv/message-box-client'
import { toast } from 'react-toastify'
import { IdentityCard } from '@bsv/identity-react'
import { playSfx } from '../utils/sfx'
import SatoshiAmount, { formatSatoshis } from './SatoshiAmount'
import { acceptIncomingPayment, rejectIncomingPayment } from '../utils/paymentCompatibility'
import { canReturn, returnDeduction } from '../utils/paymentCosts'
import { AlreadyReceived, CreditCheckFailed, pendingReview, creationRefusal, WalletNetworkError } from '../utils/paymentReview'
import { amountBand, reportTelemetryError, reportTelemetryEvent } from '../utils/telemetry'

interface PaymentListProps {
  payments: IncomingPayment[]
  paymentKey: (payment: IncomingPayment) => string
  onUpdatePayments: (payment: IncomingPayment) => void
  creditReview?: ReadonlyMap<string, 'accept' | 'return' | 'reviewed'>
  beginCredit: (payment: IncomingPayment, checked: boolean) => string | ((error: unknown, returning: boolean) => void)
  onBusy: (busy: boolean) => void
  onReturnNotice: (notice?: string) => void
  onReturnUnconfirmed: (review: { marker: string; outcome?: string }) => void
  returningDisabled: boolean
  isBulkAccepting: boolean
}

const pendingReturn = pendingReview('return')

// The wallet shows a transaction ID. Relay IDs can change on redelivery.
export function PaymentReference({ payment }: { payment: IncomingPayment }) {
  const { transaction, amount, outputIndex = 0 } = payment.token
  const reference = React.useMemo(() => {
    try {
      const tx = Transaction.fromAtomicBEEF(transaction)
      if (tx.outputs[outputIndex]?.satoshis !== amount) return
      const repeated = tx.outputs.some((out, index) => index !== outputIndex && out.satoshis === amount)
      return { txid: tx.id('hex'), repeated }
    } catch { return undefined }
  }, [transaction, amount, outputIndex])
  if (!reference) return null
  return (
    <details className='payment-reference'>
      <summary>Transaction details</summary>
      <div>Find {formatSatoshis(amount)} in your wallet history and match this transaction ID.</div>
      <code>{reference.txid}</code>
      {reference.repeated && <div>Several payments have this amount. Match output {outputIndex} too.</div>}
    </details>
  )
}

const PaymentList: React.FC<PaymentListProps> = ({
  payments, paymentKey, creditReview, beginCredit, onUpdatePayments, onBusy, onReturnNotice, onReturnUnconfirmed, returningDisabled, isBulkAccepting
}) => {
  const [checked, setChecked] = useState<IncomingPayment>()
  const [processing, setProcessing] = useState<{ id: string, action: 'accept' | 'reject' } | null>(null)
  const [selection, setSelection] = useState<{ key: string, amount: number } | null>(null)
  // Relay IDs can be reused. Keep the reviewed output, using its freshest
  // authenticated proof, and require a new choice if it disappears or changes.
  const review = selection && payments.find(payment =>
    paymentKey(payment) === selection.key && payment.token.amount === selection.amount
  )
  useEffect(() => {
    if (selection && !review) {
      setSelection(null)
      // The button that opened the dialog may no longer exist.
      document.getElementById('incoming-payments')?.focus()
      toast.info('This payment changed. Check your inbox before returning anything.')
    }
  }, [selection, review])
  const busy = isBulkAccepting || processing !== null

  const processPayment = async (payment: IncomingPayment, action: 'accept' | 'reject') => {
    if (busy || (creditReview?.has(paymentKey(payment)) && (action !== 'accept' || checked !== payment))) return
    setChecked(undefined)
    setSelection(null)
    if (action === 'reject') onReturnNotice()
    const attempt = action === 'reject' ? pendingReturn.begin() : undefined
    if (attempt && !attempt.marker) {
      if (attempt.pending) onReturnUnconfirmed({ marker: attempt.pending })
      else toast.error('Nothing returned. Allow site storage so PeerPay can flag an interrupted return.')
      return
    }
    const onFailure = beginCredit(payment, checked === payment)
    if (typeof onFailure === 'string') {
      if (attempt?.marker) pendingReturn.clear(attempt.marker)
      toast.error(onFailure)
      return
    }
    onBusy(true)
    setProcessing({ id: paymentKey(payment), action })
    let credited = false
    const finish = () => {
      credited = true
      onUpdatePayments(payment)
    }
    try {
      const format = action === 'accept'
        ? await acceptIncomingPayment(payment)
        : await rejectIncomingPayment(payment, finish)
      if (action === 'accept') {
        finish()
        toast.success(`Received ${formatSatoshis(payment.token.amount)} in your wallet.`)
        void playSfx('receive')
      } else if (attempt?.marker) {
        pendingReturn.clear(attempt.marker)
        toast.info('Payment accepted. Return submitted. Ask the sender if it arrived.')
        void playSfx('reject')
      }
      reportTelemetryEvent(`payment.${action}_succeeded`, {
        surface: 'inbox', tags: [`format:${format}`],
        context: { amountBand: amountBand(payment.token.amount) }
      })
    } catch (error) {
      if (!credited && error instanceof AlreadyReceived) {
        if (attempt?.marker) pendingReturn.clear(attempt.marker)
        finish()
        toast.info(action === 'reject' ? 'Already received. Nothing was returned.' : 'Already received. No money was added again.')
        return
      }
      if (credited && attempt?.marker) {
        const refusal = creationRefusal(error, 'return')
        const received = formatSatoshis(payment.token.amount)
        const intended = formatSatoshis(payment.token.amount - returnDeduction)
        const outcome = `You received ${received}. Your return of ${intended}`
        if (refusal) {
          pendingReturn.clear(attempt.marker)
          onReturnNotice(`${outcome} was not sent. ${refusal}`)
        } else {
          onReturnUnconfirmed({ marker: attempt.marker, outcome: `${outcome} may have gone through.` })
        }
      } else {
        if (attempt?.marker) pendingReturn.clear(attempt.marker)
        onFailure(error, action === 'reject')
        toast.error(error instanceof WalletNetworkError || error instanceof CreditCheckFailed ? error.message : 'Check wallet history to see if this payment was added.')
      }
      reportTelemetryError(`payment.${action}_failed`, error, {
        surface: 'inbox', context: { amountBand: amountBand(payment.token.amount) }
      })
    } finally {
      onBusy(false)
      setProcessing(null)
    }
  }

  if (payments.length === 0) {
    return (
      <Box className='list-surface' sx={{ px: 2, py: 2.25 }}>
        <Typography variant='body2' color='text.secondary'>
          No incoming payments to accept. Check your wallet for past payments.
        </Typography>
      </Box>
    )
  }

  return (
    <>
      <List className='list-surface' sx={{ p: 0 }}>
        {payments.map((payment, index) => {
          const key = paymentKey(payment)
          const uncertain = creditReview?.get(key)
          const processingThis = processing?.id === key && processing.action
          const returnable = canReturn(payment.token.amount)
          return (
            <ListItem
              key={key}
              aria-busy={Boolean(processingThis)}
              sx={{
                display: 'block', py: 1.6, px: 2,
                borderBottom: index < payments.length - 1 ? '1px solid rgba(168, 205, 242, 0.13)' : 'none'
              }}
            >
              <Box id={`sender-${index}`} sx={{ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
                <Box sx={{
                  flex: '1 1 15rem', minWidth: 0, overflowWrap: 'anywhere',
                  '& .MuiTypography-h6': { color: 'text.primary !important' },
                  '& .MuiTypography-body2': { color: 'text.secondary !important' }
                }}>
                  <IdentityCard identityKey={payment.sender} themeMode='dark' />
                </Box>
                <Box className='amount-inline' sx={{ flexWrap: 'wrap' }}>
                  <SatoshiAmount amount={payment.token.amount} />
                  {!uncertain && <Typography component='span' variant='body2' color='text.secondary'>· To review</Typography>}
                </Box>
              </Box>
              <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', mt: 1.5, gap: 1, justifyContent: 'flex-end' }}>
                {uncertain && (
                  <Alert severity='warning' sx={{ flex: '1 1 100%', overflowWrap: 'anywhere' }}>
                    <span id={`credit-review-${index}`}>
                      {uncertain === 'return' && 'No return was sent. '}
                      Check wallet history. If it’s there, you’re done. If you’re unsure, don’t accept it again.
                    </span>
                    <PaymentReference payment={payment} />
                  </Alert>
                )}
                {!uncertain && !returnable && (
                  <Typography variant='body2' color='text.secondary' sx={{ flex: '1 1 100%' }}>
                    You can accept this payment. Returning it requires at least 2,000 sats.
                  </Typography>
                )}
                {uncertain && (
                  <Button variant='outlined' disabled={busy} sx={{ minHeight: 44, width: '100%' }}
                    aria-describedby={`sender-${index} credit-review-${index} credit-hint-${index}`}
                    aria-expanded={checked === payment}
                    onClick={() => setChecked(payment)}>
                    I don’t see it in my wallet
                  </Button>
                )}
                {uncertain && (
                  <Typography id={`credit-hint-${index}`} role='status' variant='body2' color='text.secondary' sx={{ width: '100%' }}>
                    {checked === payment
                      ? 'History can be delayed. Only accept if you’re sure it wasn’t added.'
                      : 'This only shows the next step. It won’t retry the payment.'}
                  </Typography>
                )}
                {(!uncertain || checked === payment) && <Button
                  aria-describedby={uncertain ? `sender-${index} credit-review-${index}` : `sender-${index}`}
                  onClick={() => processPayment(payment, 'accept')}
                  variant={uncertain ? 'outlined' : 'contained'} disabled={busy} sx={{ minHeight: 44, px: { xs: 1, sm: 2 } }}
                >
                  {processingThis === 'accept' && <CircularProgress aria-label='Accepting payment' size={16} color='inherit' sx={{ mr: 1 }} />}
                  {uncertain ? 'Accept this payment' : 'Accept'}
                </Button>}
                {!uncertain && <Button
                  aria-describedby={`sender-${index}`} aria-haspopup='dialog'
                  onClick={() => setSelection({ key, amount: payment.token.amount })}
                  variant='outlined' disabled={busy || returningDisabled || !returnable} sx={{ minHeight: 44, px: { xs: 1, sm: 2 } }}
                >
                  {processingThis === 'reject' && <CircularProgress aria-label='Returning payment' size={16} color='inherit' sx={{ mr: 1 }} />}
                  Return to sender
                </Button>}
              </Box>
            </ListItem>
          )
        })}
      </List>
      {review && (
        <Dialog open onClose={() => setSelection(null)} aria-labelledby='return-title' aria-describedby='return-details return-cost'>
          <DialogTitle id='return-title'>Return payment to sender?</DialogTitle>
          <DialogContent>
            <DialogContentText id='return-details'>
              You’ll receive {formatSatoshis(review.token.amount)} and return {formatSatoshis(review.token.amount - returnDeduction)}.
              No platform fee applies.
            </DialogContentText>
            <DialogContentText id='return-cost' sx={{ mt: 1, color: 'text.primary', fontWeight: 600 }}>
              You keep {formatSatoshis(returnDeduction)} before wallet fees.
            </DialogContentText>
          </DialogContent>
          <DialogActions sx={{ flexWrap: 'wrap', gap: 1, p: 2 }}>
            <Button autoFocus sx={{ minHeight: 44 }} onClick={() => setSelection(null)}>Cancel</Button>
            <Button variant='contained' disabled={busy} sx={{ minHeight: 44 }} onClick={() => processPayment(review, 'reject')}>
              Return {formatSatoshis(review.token.amount - returnDeduction)}
            </Button>
          </DialogActions>
        </Dialog>
      )}
    </>
  )
}

export default PaymentList
