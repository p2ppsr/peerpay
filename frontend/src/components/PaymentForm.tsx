import React, { useRef, useState } from 'react'
import { Alert, AlertTitle, Button, Box, CircularProgress, Avatar, Typography, Paper } from '@mui/material'
import { IdentitySearchField } from '@bsv/identity-react'
import {
  ContactPage as ContactsIcon,
  QrCodeScanner as QrIcon,
  Person as PersonIcon,
  Schedule as PendingIcon
} from '@mui/icons-material'
import { toast } from 'react-toastify'
import { DisplayableIdentity } from '@bsv/sdk'
import ContactModal from './ContactModal'
import { sendPayment } from '../utils/peerPayClient'
import { playSfx } from '../utils/sfx'
import PaymentCost from './PaymentCost'
import { creationRefusal, pendingReview } from '../utils/paymentReview'
import { subtotal } from '../utils/paymentCosts'
import SatoshiInput from './SatoshiInput'
import { amountBand, reportTelemetryError, reportTelemetryEvent } from '../utils/telemetry'

interface PaymentFormProps {
  walletReady?: boolean
  onSend: (amount: number, recipient: string) => void
}

const focusHeading = (node: HTMLElement | null) => node?.focus()
const abbreviateKey = (key: string) => `${key.slice(0, 12)}...${key.slice(-8)}`

const pending = pendingReview('send')

const PaymentForm: React.FC<PaymentFormProps> = ({ onSend, walletReady = true }) => {
  const [recipient, setRecipient] = useState<DisplayableIdentity | null>(null)
  const [amountInSats, setAmountInSats] = useState(0)
  const [isSending, setIsSending] = useState(false)
  const sending = useRef(false)
  const [review, setReview] = useState(pending.read)
  const [refusal, setRefusal] = useState<string>()
  const [showContactModal, setShowContactModal] = useState(false)
  const [contactModalOpenMode, setContactModalOpenMode] = useState<'contacts' | 'scan'>('contacts')
  const [showPaymentSent, setShowPaymentSent] = useState(false)
  const [sentPaymentDetails, setSentPaymentDetails] = useState<{ amount: number; recipient: string } | null>(null)

  const handleIdentitySelected = (identity: DisplayableIdentity) => {
    setRecipient(identity)
  }

  const handleContactSelected = (contact: DisplayableIdentity) => {
    setRecipient(contact)
    setShowContactModal(false)
  }

  const openContactModal = (mode: 'contacts' | 'scan' = 'contacts') => {
    setContactModalOpenMode(mode)
    setShowContactModal(true)
  }

  const clearRecipient = () => {
    setRecipient(null)
  }

  const clearForm = () => {
    setRecipient(null)
    setAmountInSats(0)
  }

  const handleOkClick = () => {
    setShowPaymentSent(false)
    setSentPaymentDetails(null)
    clearForm()
  }

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (sending.current || review) return

    if (!recipient || !recipient.identityKey) {
      toast.error('Who should the payment go to?')
      return
    }

    const finalRecipientKey = recipient.identityKey.trim()

    if (finalRecipientKey.length !== 66) {
      toast.error('Invalid recipient key detected!')
      reportTelemetryEvent('payment.invalid_recipient', { surface: 'send', severity: 'warn' })
      return
    }

    if (!Number.isSafeInteger(subtotal(amountInSats)) || !Number.isSafeInteger(amountInSats) || amountInSats <= 0) {
      toast.error('How much do you want to send?')
      return
    }

    const { marker, pending: existing } = pending.begin()
    if (!marker) {
      if (existing) setReview(existing)
      else setRefusal('Nothing sent. Allow site storage so PeerPay can flag an interrupted payment.')
      return
    }
    sending.current = true
    setIsSending(true)
    setRefusal(undefined)
    reportTelemetryEvent('payment.send_started', {
      surface: 'send',
      context: { amountBand: amountBand(amountInSats) }
    })

    try {
      await sendPayment({ recipient: finalRecipientKey, amount: amountInSats })
    } catch (error) {
      const reason = creationRefusal(error)
      if (reason) {
        pending.clear(marker)
        setRefusal(reason)
      } else {
        setReview(marker)
      }
      reportTelemetryError('payment.send_failed', error, {
        surface: 'send',
        tags: [reason ? 'outcome:declined' : 'outcome:unconfirmed'],
        context: { amountBand: amountBand(amountInSats) }
      })
      return
    } finally {
      sending.current = false
      setIsSending(false)
    }
    pending.clear(marker)
    setSentPaymentDetails({ amount: amountInSats, recipient: finalRecipientKey })
    setShowPaymentSent(true)
    onSend(amountInSats, finalRecipientKey)
    void playSfx('send')
    reportTelemetryEvent('payment.send_succeeded', {
      surface: 'send',
      tags: ['outcome:submitted'],
      context: { amountBand: amountBand(amountInSats) }
    })
  }

  if (review) {
    return (
      <Box className='payment-form-root'>
        <Alert severity='warning' sx={{ overflowWrap: 'anywhere' }} tabIndex={-1} ref={focusHeading}>
          <AlertTitle>Payment unconfirmed</AlertTitle>
          {recipient && (
            <Box sx={{ mb: 1 }}>
              To {recipient.name || abbreviateKey(recipient.identityKey)}
              <PaymentCost amount={amountInSats} />
            </Box>
          )}
          Check wallet history and ask the recipient before sending again. The payment may have gone through.
        </Alert>
        <Button
          variant='outlined' sx={{ minHeight: 44 }}
          aria-label='I checked wallet history for this payment'
          onClick={() => {
            clearForm()
            setReview(pending.clear(review))
          }}
        >
          I checked wallet history
        </Button>
      </Box>
    )
  }

  if (!walletReady) return null

  if (showPaymentSent && sentPaymentDetails) {
    const recipientName = recipient?.name || 'Recipient'
    const recipientKey = recipient?.abbreviatedKey || abbreviateKey(sentPaymentDetails.recipient)

    return (
      <Box className='payment-form-root' sx={{ py: 1 }}>
        <Paper
          className='peerpay-panel'
          sx={{
            p: { xs: 1.5, sm: 3 },
            borderColor: 'rgba(95, 226, 196, 0.45)',
            textAlign: 'center',
            overflowWrap: 'anywhere'
          }}
        >
          <PendingIcon sx={{ fontSize: 40, color: 'primary.main', mb: 1 }} />
          <Typography variant='h5' component='h2' tabIndex={-1} ref={focusHeading} sx={{ mb: 1 }}>
            Payment submitted
          </Typography>
          <Typography variant='body2' role='status' color='text.secondary' sx={{ mb: 2 }}>
            The recipient needs to accept this payment. Ask them to confirm it arrived.
          </Typography>
          <Box
            sx={{
              maxWidth: 380,
              mx: 'auto',
              p: 1.5,
              borderRadius: 2,
              border: '1px solid rgba(168, 205, 242, 0.2)',
              bgcolor: 'rgba(9, 18, 33, 0.52)',
              display: 'flex',
              alignItems: 'center',
              gap: 1.25,
              textAlign: 'left'
            }}
          >
            <Avatar src={recipient?.avatarURL} sx={{ width: 44, height: 44, bgcolor: 'primary.main', color: 'primary.contrastText' }}>
              {(recipientName || '?').slice(0, 1).toUpperCase()}
            </Avatar>
            <Box sx={{ minWidth: 0 }}>
              <Typography variant='subtitle1' sx={{ fontWeight: 700 }} noWrap>
                {recipientName}
              </Typography>
              <Typography variant='body2' color='text.secondary' sx={{ fontFamily: '"IBM Plex Mono", "Consolas", monospace' }} noWrap>
                {recipientKey}
              </Typography>
            </Box>
          </Box>
          <Box sx={{ mt: 2 }}><PaymentCost amount={sentPaymentDetails.amount} /></Box>
        </Paper>
        <Box component='details'>
          <Box component='summary' sx={{ cursor: 'pointer', minHeight: 44, py: 1, color: 'primary.main' }}>
            How to check this payment
          </Box>
          Check wallet history for the final debit. The recipient can accept in PeerPay under Incoming Payments.
          If you’re unsure, don’t pay again.
        </Box>
        <Button className='send-payment-btn' variant='contained' onClick={handleOkClick}>
          Done
        </Button>
      </Box>
    )
  }

  return (
    <Box component='form' onSubmit={handleSubmit} className='payment-form-root'>
      {refusal && <Alert severity='info' onClose={() => setRefusal(undefined)}>{refusal}</Alert>}
      {recipient ? (
        <Box className='recipient-card'>
          <Avatar src={recipient.avatarURL} sx={{ bgcolor: 'primary.main', width: 44, height: 44 }}>
            {recipient.avatarURL ? null : <PersonIcon />}
          </Avatar>
          <Box sx={{ minWidth: 0, flex: '1 1 8rem' }}>
            <Typography variant='subtitle1' noWrap sx={{ fontWeight: 600 }}>
              {recipient.name || 'Unknown Contact'}
            </Typography>
            <Typography
              variant='body2'
              color='text.secondary'
              sx={{
                fontFamily: '"IBM Plex Mono", "Consolas", monospace',
                fontSize: '0.78rem',
                overflowWrap: 'anywhere'
              }}
            >
              {recipient.abbreviatedKey || recipient.identityKey}
            </Typography>
          </Box>
          <Button sx={{ minHeight: 44, ml: 'auto' }} onClick={clearRecipient} disabled={isSending}>
            Change
          </Button>
        </Box>
      ) : (
        <>
          <Box className='recipient-options-grid'>
            <Button
              className='recipient-option-btn'
              variant='outlined'
              startIcon={<ContactsIcon />}
              onClick={() => openContactModal('contacts')}
            >
              Select Contact
            </Button>
            <Button
              className='recipient-option-btn'
              variant='outlined'
              startIcon={<QrIcon />}
              onClick={() => openContactModal('scan')}
            >
              Scan QR
            </Button>
          </Box>
          <p className='soft-note'>Search for an identity if the recipient is not in your contacts.</p>
          <Box className='search-shell'>
            <IdentitySearchField
              onIdentitySelected={handleIdentitySelected}
              appName='PeerPay'
              width='100%'
              font='"Sora", "Avenir Next", "Segoe UI", sans-serif'
            />
          </Box>
        </>
      )}

      <Box className='amount-shell'>
        <SatoshiInput
          disabled={isSending}
          onSatoshisChange={(sats: number | null) => {
            setAmountInSats(typeof sats === 'number' ? sats : 0)
          }}
        />
      </Box>

      {amountInSats > 0 && (
        <Box aria-live='polite' id='payment-cost' sx={{ overflowWrap: 'anywhere' }}>
          <PaymentCost amount={amountInSats} />
        </Box>
      )}
      <Button
        className='send-payment-btn'
        aria-describedby={amountInSats > 0 ? 'payment-cost' : undefined}
        type='submit'
        variant='contained'
        disabled={isSending || !Number.isSafeInteger(subtotal(amountInSats))}
        fullWidth
      >
        {isSending ? (
          <>
            <CircularProgress aria-hidden size={20} color='inherit' sx={{ mr: 1 }} />
            Sending...
          </>
        ) : 'Send Payment'}
      </Button>

      <ContactModal
        open={showContactModal}
        onClose={() => setShowContactModal(false)}
        onContactSelected={handleContactSelected}
        openMode={contactModalOpenMode}
      />
    </Box>
  )
}

export default PaymentForm
