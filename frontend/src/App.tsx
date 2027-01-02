import React, { useState } from 'react'
import { Alert, AlertTitle, Container, Typography, Box, LinearProgress, Button, CircularProgress, Paper } from '@mui/material'
import PaymentForm from './components/PaymentForm'
import PaymentList, { PaymentReference } from './components/PaymentList'
import RecentlySentList from './components/RecentlySentList'

import './App.scss'
import { toast } from 'react-toastify'

import constants from './utils/constants'
import { AlreadyReceived, pendingReview, WalletNetworkError } from './utils/paymentReview'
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
// Keep credited and attempted amounts only in this view. A restored marker
// (or one from a different tab) cannot prove which payment was credited.
const storedReturn = (marker: string | null): { marker: string; outcome?: string } | null =>
  marker ? { marker } : null
const focusOutcome = (node: HTMLElement | null) => node?.focus()

const App: React.FC = () => {
  const { payments, receipt, clearReceipt, paymentKey, creditReview, beginCredit, dismissCreditReminder, inboxStatus, liveFailed, unreadable, connectionHint, refresh, finish } = useInbox()
  const walletReady = inboxStatus !== 'connecting' && inboxStatus !== 'disconnected'
  const [recentlySent, setRecentlySent] = useState<SentPayment[]>([])
  const [rowBusy, setRowBusy] = useState(false)
  const [returnNotice, setReturnNotice] = useState<string>()
  const [returnUnconfirmed, setReturnUnconfirmed] = useState(() => storedReturn(pendingReturn.read()))
  const ready = payments.filter(p => paymentKey && !creditReview?.has(paymentKey(p)))
  const listed = new Set(paymentKey ? payments.map(paymentKey) : [])
  const reminders = [...(creditReview ?? [])].flatMap(([key, state]) =>
    !listed.has(key) && state !== 'reviewed' ? [key] : [])
  const showEmptyInbox = !returnNotice && !receipt && !reminders.length && inboxStatus === 'ready' && !liveFailed && !unreadable && !returnUnconfirmed
  const [bulkAccepting, setBulkAccepting] = useState(false)
  const [checking, setChecking] = useState(false)
  const checkWallet = async () => {
    if (!receipt || checking || bulkAccepting || rowBusy) return
    setChecking(true)
    try {
      await clearReceipt(receipt)
      toast.info('Already received. The notice was cleared.')
    } catch (error) {
      toast.error(error instanceof WalletNetworkError
        ? error.message
        : 'Couldn’t verify this receipt. Check your wallet history. No money moved.')
    } finally {
      setChecking(false)
    }
  }

  const totalIncomingAmount = ready.reduce((sum, payment) => {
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
    if (!ready.length || rowBusy || bulkAccepting) return
    setBulkAccepting(true)
    reportTelemetryEvent('payments.bulk_accept_started', {
      surface: 'inbox',
      context: { paymentCount: ready.length }
    })
    let prior = 0
    const results: Array<{ ok: boolean }> = []
    for (const p of ready) {
      const onFailure = beginCredit(p)
      if (typeof onFailure === 'string') {
        toast.error(onFailure)
        break
      }
      try {
        await acceptIncomingPayment(p)
        finish(p)
        results.push({ ok: true })
      } catch (e) {
        if (e instanceof AlreadyReceived) {
          finish(p)
          prior++
          continue
        }
        onFailure(e)
        if (e instanceof WalletNetworkError) {
          toast.error(e.message)
          break
        }
        reportTelemetryError('payment.accept_failed', e, { surface: 'inbox', tags: ['mode:bulk'] })
        results.push({ ok: false })
      }
    }
    const accepted = results.filter(r => r.ok).length
    const failed = results.length - accepted
    if (prior) toast.info(`${prior} already received. No money was added again.`)
    if (accepted) toast.success(`Accepted ${accepted} payment${accepted !== 1 ? 's' : ''}.`)
    if (failed) toast.error(`Check wallet history for ${failed} ${failed === 1 ? 'payment. It' : 'payments. They'} may already be there.`)
    reportTelemetryEvent('payments.bulk_accept_finished', {
      surface: 'inbox',
      severity: failed ? 'warn' : 'info',
      context: { attempted: results.length, accepted, failed }
    })
    setBulkAccepting(false)
  }

  return (
    <Container component='main' maxWidth='sm' className='peerpay-app'>
      <Box className='peerpay-shell'>
        <Box className='peerpay-hero'>
          <Typography variant='inherit' component='h1'><img className='peerpay-logo' src='/PeerPay.png' alt='PeerPay' /></Typography>
          <Typography className='peerpay-subtitle'>
            {constants.networkPreset === 'teratestnet' ? 'Terra test network · Test payments only' : 'Simple Peer-to-peer Payments'}
          </Typography>
        </Box>

        <Paper className='peerpay-panel' sx={{ p: { xs: 2, sm: 2.5 } }}>
          <PaymentForm onSend={handlePaymentSent} walletReady={walletReady} />
          {inboxStatus === 'connecting' && <Typography role='status'>Connecting to your wallet…</Typography>}
          {inboxStatus === 'disconnected' && (
            <Box sx={{ display: 'grid', gap: 1.5 }}>
              <Typography component='h2' variant='h6'>Connect your wallet</Typography>
              <Typography role='status' color='text.secondary'>
                {connectionHint ?? 'Open and unlock your wallet, then allow PeerPay to identify your wallet for payments.'}
              </Typography>
              <Button variant='contained' sx={{ minHeight: 48 }} onClick={refresh}>Connect wallet</Button>
            </Box>
          )}
        </Paper>

        {recentlySent.length > 0 && (
          <Paper className='peerpay-panel peerpay-section'>
            <Typography variant='h6' component='h2' className='peerpay-section-title'>
              Submitted this session
            </Typography>
            <RecentlySentList payments={recentlySent} />
          </Paper>
        )}

        <Paper hidden={!walletReady && !returnUnconfirmed && !returnNotice} className='peerpay-panel peerpay-section'>
          <Typography id='incoming-payments' tabIndex={-1} variant='h6' component='h2' className='peerpay-section-title'>
            Incoming Payments
          </Typography>
          {returnNotice && (
            <Alert severity='info' tabIndex={-1} ref={focusOutcome} sx={{ mb: 2, overflowWrap: 'anywhere' }}>
              {returnNotice}
              <Button color='inherit' variant='outlined' sx={{ display: 'block', mt: 1, minHeight: 44 }}
                onClick={() => {
                  setReturnNotice(undefined)
                  document.getElementById('incoming-payments')?.focus()
                }}>
                Dismiss
              </Button>
            </Alert>
          )}
          {receipt && !returnUnconfirmed && inboxStatus === 'ready' && (
            <Alert role='status' severity='info' sx={{ mb: 2 }}>
              {!payments.length && !unreadable && !liveFailed && 'No incoming payments to accept. '}
              Check an earlier <SatoshiAmount amount={receipt.token.amount} /> payment to clear its notice. No money will move.
              <PaymentReference payment={receipt} />
              <Button color='inherit' variant='outlined' sx={{ display: 'block', m: 1, minHeight: 44 }}
                disabled={checking || rowBusy || bulkAccepting} onClick={checkWallet}>
                {checking ? 'Checking…' : 'Check wallet'}
              </Button>
            </Alert>
          )}
          {reminders.length > 0 && inboxStatus === 'ready' && (
            <Alert severity='warning' sx={{ mb: 2 }}>
              An earlier payment may already be in your wallet. Check wallet history before taking further action.
              <Button color='inherit' variant='outlined' sx={{ display: 'block', mt: 1, minHeight: 44 }}
                onClick={() => dismissCreditReminder(reminders)}>
                Dismiss reminder
              </Button>
            </Alert>
          )}
          {ready.length > 1 && (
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
                  {ready.length} payment{ready.length !== 1 ? 's' : ''} • Total
                </Typography>
                <Box className='amount-inline amount-inline-total'>
                  <SatoshiAmount amount={totalIncomingAmount} />
                </Box>
              </Box>
              <Button
                variant='contained'
                color='primary'
                onClick={handleAcceptAll}
                disabled={checking || bulkAccepting || rowBusy}
                sx={{ minHeight: 44 }}
              >
                {bulkAccepting ? (
                  <>
                    <CircularProgress aria-hidden size={16} color='inherit' sx={{ mr: 1 }} />
                    Accepting...
                  </>
                ) : `Accept All (${ready.length})`}
              </Button>
            </Box>
          )}
          {returnUnconfirmed && (
            <Alert key={returnUnconfirmed.marker} severity='warning' tabIndex={-1}
              ref={returnUnconfirmed.outcome ? focusOutcome : undefined} sx={{ mb: 2, overflowWrap: 'anywhere' }}>
              <AlertTitle>Check your return</AlertTitle>
              {returnUnconfirmed.outcome ?? 'Your return may have gone through.'} Check wallet history and ask the sender if it arrived.
              <Button color='inherit' variant='outlined' sx={{ display: 'block', mt: 1, minHeight: 44 }}
                aria-label='I checked wallet history for this return'
                onClick={() => {
                  setReturnUnconfirmed(storedReturn(pendingReturn.clear(returnUnconfirmed.marker)))
                  document.getElementById('incoming-payments')?.focus()
                }}>
                I checked wallet history
              </Button>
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
          {paymentKey && (showEmptyInbox || payments.length > 0) && (
            <PaymentList
              payments={payments}
              paymentKey={paymentKey}
              onUpdatePayments={finish}
              creditReview={creditReview}
              beginCredit={beginCredit}
              onBusy={setRowBusy}
              onReturnNotice={setReturnNotice}
              onReturnUnconfirmed={setReturnUnconfirmed}
              returningDisabled={!!returnUnconfirmed}
              isBulkAccepting={checking || bulkAccepting || rowBusy}
            />
          )}
        </Paper>
      </Box>
    </Container>
  )
}

export default App
