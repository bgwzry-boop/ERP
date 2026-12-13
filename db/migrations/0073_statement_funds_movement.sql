-- Preserve the gross receipt and record how its excess was allocated.
-- The issued amount never changes. Only the spendable remainder decreases.
ALTER TABLE variance_records ADD COLUMN IF NOT EXISTS funds_movement JSONB;
ALTER TABLE variance_records ADD CONSTRAINT variance_funds_movement_valid CHECK (
  funds_movement IS NULL OR (
    jsonb_typeof(funds_movement) = 'object'
    AND funds_movement ? 'kind' AND funds_movement ->> 'kind' = handling_result
    AND handling_result IN ('overpayment_credit','overpayment_refund','overpayment_offset','apply_credit')
    AND variance_amount > 0
    AND (handling_result <> 'overpayment_credit' OR (
      funds_movement ? 'remainingCents'
      AND jsonb_typeof(funds_movement -> 'remainingCents') = 'number'
      AND (funds_movement ->> 'remainingCents')::bigint BETWEEN 0 AND variance_amount * 100
    ))
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS variance_overpayment_once_per_payment
  ON variance_records (payment_record_id)
  WHERE funds_movement IS NOT NULL AND handling_result <> 'apply_credit';
CREATE UNIQUE INDEX IF NOT EXISTS variance_overpayment_unique_refund
  ON variance_records (attachment_id) WHERE handling_result = 'overpayment_refund';
