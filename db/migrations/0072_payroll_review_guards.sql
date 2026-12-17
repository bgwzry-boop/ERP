-- Keep previous positions when the employee profile or an import changes the current one.
-- Historical payroll runs, lines and their calculation JSON are never updated here.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS payroll_position_history_json JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE OR REPLACE FUNCTION retain_employee_payroll_position() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.payroll_position_history_json := OLD.payroll_position_history_json;
  IF NEW.payroll_position_key IS NOT DISTINCT FROM OLD.payroll_position_key
     AND jsonb_array_length(OLD.payroll_position_history_json) > 0
     AND NEW.wage_effective_from IS DISTINCT FROM OLD.wage_effective_from THEN
    RAISE EXCEPTION 'existing payroll position boundary cannot be overwritten' USING ERRCODE = '23514',
      CONSTRAINT = 'employee_payroll_position_boundary';
  END IF;
  IF NEW.payroll_position_key IS DISTINCT FROM OLD.payroll_position_key
     AND (COALESCE(OLD.payroll_position_key, '') <> '' OR jsonb_array_length(OLD.payroll_position_history_json) > 0) THEN
    IF NEW.wage_effective_from IS NULL OR NEW.wage_effective_from < COALESCE(OLD.wage_effective_from, OLD.hire_date) THEN
      RAISE EXCEPTION 'new payroll position requires an effective date in order' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(OLD.payroll_position_key, '') = '' THEN RETURN NEW; END IF;
    NEW.payroll_position_history_json := OLD.payroll_position_history_json || jsonb_build_array(jsonb_build_object(
      'payrollPositionKey', OLD.payroll_position_key, 'effectiveFrom', COALESCE(OLD.wage_effective_from, OLD.hire_date),
      'effectiveUntil', NEW.wage_effective_from));
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_employee_payroll_position ON employees;
CREATE TRIGGER trg_employee_payroll_position BEFORE UPDATE ON employees
FOR EACH ROW EXECUTE FUNCTION retain_employee_payroll_position();

-- Source punches are immutable. A new id is a change in the basis of a review.
ALTER TABLE attendance_day_reviews
  ADD COLUMN IF NOT EXISTS reviewed_punch_ids_json JSONB,
  ADD COLUMN IF NOT EXISTS prior_reviews_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE attendance_day_reviews DROP CONSTRAINT IF EXISTS attendance_review_day_minutes;
ALTER TABLE attendance_day_reviews ADD CONSTRAINT attendance_review_day_minutes
  CHECK (adjusted_work_minutes IS NULL OR adjusted_work_minutes BETWEEN 0 AND 1440) NOT VALID;

-- Draft creation uses the same key. Query again *after* acquiring the transaction
-- lock, even if another revision committed while the outer statement was waiting.
CREATE OR REPLACE FUNCTION guard_current_payroll_revision() RETURNS trigger
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  month_start DATE := (NEW.payroll_month || '-01')::date;
  next_month DATE := month_start + INTERVAL '1 month';
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('payroll-run:' || NEW.payroll_month, 0));
  IF TG_OP = 'UPDATE' AND EXISTS (
    SELECT 1 FROM payroll_runs WHERE payroll_month = NEW.payroll_month AND revision > NEW.revision
  ) THEN
    RAISE EXCEPTION 'payroll revision superseded' USING ERRCODE = '23514', CONSTRAINT = 'payroll_current_revision';
  END IF;
  -- Independent API workers may hold a pre-import snapshot of the same batch.
  -- Never substitute the latest attendance for the values on an existing line.
  IF TG_OP = 'UPDATE' AND EXISTS (
    SELECT 1 FROM payroll_lines l
    WHERE l.payroll_run_id = NEW.id AND (
      CASE WHEN l.calculation_json ? 'attendanceBasis' THEN
        l.calculation_json->'attendanceBasis' IS DISTINCT FROM jsonb_build_object(
          'punches', (SELECT COALESCE(jsonb_agg(p.id ORDER BY p.id COLLATE "C"), '[]'::jsonb)
            FROM attendance_punches p WHERE p.employee_id = l.employee_id
              AND p.local_work_date >= month_start AND p.local_work_date < next_month),
          'reviews', (SELECT COALESCE(jsonb_object_agg(r.id, jsonb_build_array(r.status,
            r.adjusted_work_minutes, jsonb_array_length(r.prior_reviews_json))), '{}'::jsonb)
            FROM attendance_day_reviews r WHERE r.employee_id = l.employee_id
              AND r.work_date >= month_start AND r.work_date < next_month)
        )
      ELSE
        EXISTS (SELECT 1 FROM attendance_punches p WHERE p.employee_id = l.employee_id
          AND p.local_work_date >= month_start AND p.local_work_date < next_month AND p.created_at > OLD.generated_at)
        OR EXISTS (SELECT 1 FROM attendance_day_reviews r WHERE r.employee_id = l.employee_id
          AND r.work_date >= month_start AND r.work_date < next_month
          AND (r.updated_at > OLD.generated_at OR r.adjusted_work_minutes NOT BETWEEN 0 AND 1440))
      END
    )
  ) THEN
    RAISE EXCEPTION 'attendance changed after the payroll run was generated' USING ERRCODE = '23514',
      CONSTRAINT = 'payroll_attendance_basis';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_current_payroll_revision ON payroll_runs;
CREATE TRIGGER trg_current_payroll_revision BEFORE INSERT OR UPDATE OF status ON payroll_runs
FOR EACH ROW EXECUTE FUNCTION guard_current_payroll_revision();
