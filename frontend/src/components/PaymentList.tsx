import React, { useState } from 'react'
import {
  List, ListItem, Button, Box, Typography, CircularProgress,
  Dialog, DialogActions, DialogTitle, DialogContent, DialogContentText
} from '@mui/material'
import type { IncomingPayment } from '@bsv/message-box-client'
import { toast } from 'react-toastify'
import { IdentityCard } from '@bsv/identity-react'
import { playSfx } from '../utils/sfx'
import SatoshiAmount, { formatSatoshis } from './SatoshiAmount'
import { acceptIncomingPayment, rejectIncomingPayment } from '../utils/paymentCompatibility'
import { canReturn, returnDeduction } from '../utils/paymentCosts'
import { pendingReview, creationRefusal, WalletNetworkError } from '../utils/paymentReview'
import { amountBand, reportTelemetryError, reportTelemetryEvent } from '../utils/telemetry'

interface PaymentListProps {
  payments: IncomingPayment[]
  onUpdatePayments: (payment: IncomingPayment) => void
  onBusy: (busy: boolean) => void
  onReturnUnconfirmed: (marker: string) => void
  returningDisabled: boolean
  isBulkAccepting: boolean
}

const pendingReturn = pendingReview('return')

const PaymentList: React.FC<PaymentListProps> = ({
  payments, onUpdatePayments, onBusy, onReturnUnconfirmed, returningDisabled, isBulkAccepting
}) => {
  const [processing, setProcessing] = useState<{ id: string, action: 'accept' | 'reject' } | null>(null)
  const [review, setReview] = useState<IncomingPayment | null>(null)
  const busy = isBulkAccepting || processing !== null

  const processPayment = async (payment: IncomingPayment, action: 'accept' | 'reject') => {
    if (busy) return
    setReview(null)
    const attempt = action === 'reject' ? pendingReturn.begin() : undefined
    if (attempt && !attempt.marker) {
      if (attempt.pending) onReturnUnconfirmed(attempt.pending)
      else toast.error('Nothing returned. Allow site storage so PeerPay can flag an interrupted return.')
      return
    }
    onBusy(true)
    setProcessing({ id: payment.messageId, action })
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
        toast.success('Payment accepted.')
        void playSfx('receive')
      } else if (attempt?.marker) {
        pendingReturn.clear(attempt.marker)
        toast.info('Payment accepted. Return submitted. Ask the sender to confirm receipt.')
        void playSfx('reject')
      }
      reportTelemetryEvent(`payment.${action}_succeeded`, {
        surface: 'inbox', tags: [`format:${format}`],
        context: { amountBand: amountBand(payment.token.amount) }
      })
    } catch (error) {
      if (credited && attempt?.marker) {
        const refusal = creationRefusal(error)
        if (refusal) {
          pendingReturn.clear(attempt.marker)
          toast.error(`Payment accepted. Return not sent. ${refusal}`, { autoClose: false })
        } else {
          onReturnUnconfirmed(attempt.marker)
        }
      } else {
        if (attempt?.marker) pendingReturn.clear(attempt.marker)
        toast.error(error instanceof WalletNetworkError ? error.message : 'Wallet credit unconfirmed. Check wallet history before trying again.')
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
          No incoming payments yet.
        </Typography>
      </Box>
    )
  }

  return (
    <>
      <List className='list-surface' sx={{ p: 0 }}>
        {payments.map((payment, index) => {
          const processingThis = processing?.id === payment.messageId && processing.action
          const returnable = canReturn(payment.token.amount)
          return (
            <ListItem
              key={payment.messageId}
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
                <Box className='amount-inline amount-inline-positive'>
                  <Typography component='span' variant='subtitle1' className='amount-sign'>+</Typography>
                  <SatoshiAmount amount={payment.token.amount} />
                </Box>
              </Box>
              <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', mt: 1.5, gap: 1, justifyContent: 'flex-end' }}>
                {!returnable && (
                  <Typography variant='body2' color='text.secondary' sx={{ flex: '1 1 100%' }}>
                    You can accept this payment. Returning it requires at least 2,000 sats.
                  </Typography>
                )}
                <Button
                  aria-describedby={`sender-${index}`}
                  onClick={() => processPayment(payment, 'accept')}
                  variant='contained' disabled={busy} sx={{ minHeight: 44 }}
                >
                  {processingThis === 'accept' && <CircularProgress size={16} color='inherit' sx={{ mr: 1 }} />}
                  Accept
                </Button>
                <Button
                  aria-describedby={`sender-${index}`} aria-haspopup='dialog'
                  onClick={() => setReview(payment)}
                  variant='outlined' disabled={busy || returningDisabled || !returnable} sx={{ minHeight: 44 }}
                >
                  {processingThis === 'reject' && <CircularProgress size={16} color='inherit' sx={{ mr: 1 }} />}
                  Return
                </Button>
              </Box>
            </ListItem>
          )
        })}
      </List>
      {review && (
        <Dialog open onClose={() => setReview(null)} aria-labelledby='return-title' aria-describedby='return-details return-cost'>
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
            <Button autoFocus sx={{ minHeight: 44 }} onClick={() => setReview(null)}>Cancel</Button>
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
