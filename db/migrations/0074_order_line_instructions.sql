-- Capture instructions at confirmation, including the originating draft line.
-- Legacy orders have no reliable split between customer and office text.
ALTER TABLE order_lines
  ADD COLUMN IF NOT EXISTS instructions_json JSONB NOT NULL DEFAULT '{}'::jsonb;
