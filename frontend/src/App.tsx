import React, { useState } from 'react'
import { Alert, Container, Typography, Box, LinearProgress, Button, CircularProgress, Paper } from '@mui/material'
import PaymentForm from './components/PaymentForm'
import PaymentList from './components/PaymentList'
import RecentlySentList from './components/RecentlySentList'

import './App.scss'
import { toast } from 'react-toastify'

import { pendingReview } from './utils/paymentReview'
import { useInbox } from './utils/useInbox'
import SatoshiAmount from './components/SatoshiAmount'
import { acceptIncomingPayment } from './utils/paymentCompatibility'
import { reportTelemetryError, reportTelemetryEvent } from './utils/telemetry'

// Interface for sent payments
export interface SentPayment {
  amount: number
  recipient: string
  timestamp: number
  id: string
}

const pendingReturn = pendingReview('return')

const App: React.FC = () => {
  const { payments, inboxStatus, liveFailed, unreadable, refresh, finish } = useInbox()
  const [recentlySent, setRecentlySent] = useState<SentPayment[]>([])
  const [rowBusy, setRowBusy] = useState(false)
  const [returnUnconfirmed, setReturnUnconfirmed] = useState(pendingReturn.read)
  const [bulkAccepting, setBulkAccepting] = useState(false)

  const totalIncomingAmount = payments.reduce((sum, payment) => {
    const amount = Number(payment.token.amount)
    return sum + (Number.isFinite(amount) ? amount : 0)
  }, 0)

  // Handle payment sent
  const handlePaymentSent = (amount: number, recipient: string) => {
    const sentPayment: SentPayment = {
      id: Date.now().toString(),
      amount,
      recipient,
      timestamp: Date.now()
    }

    setRecentlySent(prev => [sentPayment, ...prev.slice(0, 4)]) // Keep only last 5 sent payments
    refresh()
  }
  const handleAcceptAll = async () => {
    if (!payments.length || rowBusy || bulkAccepting) return
    setBulkAccepting(true)
    reportTelemetryEvent('payments.bulk_accept_started', {
      surface: 'inbox',
      context: { paymentCount: payments.length }
    })
    const results: Array<{ ok: boolean }> = []
    for (const p of payments) {
      try {
        await acceptIncomingPayment(p)
        finish(p)
        results.push({ ok: true })
      } catch (e) {
        reportTelemetryError('payment.accept_failed', e, { surface: 'inbox', tags: ['mode:bulk'] })
        results.push({ ok: false })
      }
    }
    const accepted = results.filter(r => r.ok).length
    const failed = results.length - accepted
    if (accepted) toast.success(`Accepted ${accepted} payment${accepted !== 1 ? 's' : ''}.`)
    if (failed) toast.error(`${failed} payment${failed !== 1 ? 's' : ''} unconfirmed. Check wallet history before trying again.`)
    reportTelemetryEvent('payments.bulk_accept_finished', {
      surface: 'inbox',
      severity: failed ? 'warn' : 'info',
      context: { attempted: results.length, accepted, failed }
    })
    setBulkAccepting(false)
  }

  return (
    <Container maxWidth='sm' className='peerpay-app'>
      <Box className='peerpay-shell'>
        <Box className='peerpay-hero'>
          <img className='peerpay-logo' src='/PeerPay.png' alt='PeerPay' />
          <Typography className='peerpay-subtitle'>Simple Peer-to-peer Payments</Typography>
        </Box>

        <Paper className='peerpay-panel' sx={{ p: { xs: 2, sm: 2.5 } }}>
          <PaymentForm onSend={handlePaymentSent} />
        </Paper>

        {recentlySent.length > 0 && (
          <Paper className='peerpay-panel peerpay-section'>
            <Typography variant='h6' component='h2' className='peerpay-section-title'>
              Recently Sent
            </Typography>
            <RecentlySentList payments={recentlySent} />
          </Paper>
        )}

        <Paper className='peerpay-panel peerpay-section'>
          <Typography variant='h6' component='h2' className='peerpay-section-title'>
            Incoming Payments
          </Typography>
          {payments.length > 1 && (
            <Box
              sx={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                mb: 2,
                gap: 1,
                flexWrap: 'wrap'
              }}
            >
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
                <Typography variant='body2' color='text.secondary' component='span'>
                  {payments.length} payment{payments.length !== 1 ? 's' : ''} • Total
                </Typography>
                <Box className='amount-inline amount-inline-total'>
                  <SatoshiAmount amount={totalIncomingAmount} />
                </Box>
              </Box>
              <Button
                variant='contained'
                color='primary'
                onClick={handleAcceptAll}
                disabled={bulkAccepting || rowBusy}
                sx={{ minHeight: 44 }}
              >
                {bulkAccepting ? (
                  <>
                    <CircularProgress size={16} color='inherit' sx={{ mr: 1 }} />
                    Accepting...
                  </>
                ) : `Accept All (${payments.length})`}
              </Button>
            </Box>
          )}
          {returnUnconfirmed && (
            <Alert severity='warning' sx={{ mb: 2 }} onClose={() => {
              pendingReturn.set(false)
              setReturnUnconfirmed(false)
            }}>
              Payment accepted. The return is unconfirmed. Check wallet history before sending again.
            </Alert>
          )}
          {inboxStatus === 'loading' && (
            <LinearProgress aria-label='Loading incoming payments' sx={{ mb: 2, borderRadius: 999 }} />
          )}
          {(inboxStatus === 'failed' || ((liveFailed || unreadable) && inboxStatus !== 'loading')) && (
            <Alert severity='warning' sx={{ mb: 2, alignItems: 'center', '& .MuiAlert-message': { width: '100%' } }}>
              <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
                <Box sx={{ flex: '1 1 11rem' }}>
                  {inboxStatus === 'failed' ? 'Couldn’t load incoming payments.'
                    : liveFailed ? 'Live updates paused. Check for new payments.'
                    : 'Some incoming payments couldn’t be read. Check your wallet before trying again.'}
                </Box>
                <Button color='inherit' variant='outlined' sx={{ minHeight: 44 }} onClick={refresh}>Try again</Button>
              </Box>
            </Alert>
          )}
          {((inboxStatus === 'ready' && !liveFailed && !unreadable) || payments.length > 0) && (
            <PaymentList
              payments={payments}
              onUpdatePayments={finish}
              onBusy={setRowBusy}
              onReturnUnconfirmed={() => setReturnUnconfirmed(true)}
              returningDisabled={returnUnconfirmed}
              isBulkAccepting={bulkAccepting || rowBusy}
            />
          )}
        </Paper>
      </Box>
    </Container>
  )
}

export default App
