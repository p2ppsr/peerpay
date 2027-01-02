import React from 'react'
import { Box, Typography } from '@mui/material'
import { platformCharge, subtotal } from '../utils/paymentCosts'
import { formatSatoshis } from './SatoshiAmount'

// The payment transport does not report the final wallet fee or recipient credit.
export default function PaymentCost({ amount }: { amount: number }) {
  const total = subtotal(amount)
  if (!Number.isSafeInteger(total)) return <Typography>Enter a smaller amount.</Typography>
  return (
    <Box sx={{ overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' }}>
      {platformCharge > 0 && (
        <Typography variant='body2' color='text.secondary' component='div'>
          For recipient · {formatSatoshis(amount)}<br />
          Metanet platform fee · {formatSatoshis(platformCharge)}
        </Typography>
      )}
      <Typography sx={{ fontWeight: 700, mt: 0.5 }}>
        Total {formatSatoshis(total)} before wallet fees
      </Typography>
    </Box>
  )
}
