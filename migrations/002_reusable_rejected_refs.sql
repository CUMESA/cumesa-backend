-- A reference stays reserved while pending or verified; rejected claims free it. No records change.
CREATE UNIQUE INDEX IF NOT EXISTS payment_claims_ref_active ON payment_claims (payment_ref) WHERE status <> 'rejected';
DROP INDEX IF EXISTS idx_payment_claims_ref_unique;
