-- ============================================================================
-- 0044 — the network average's lookup
-- ============================================================================
--
-- A transfer received with no cost stated is valued at the NETWORK average of
-- the product as at its date (posting/books.ts `transferInValues`), and that
-- value now feeds the receiving outlet's weighted average — so it is read on
-- every sale costed at a transfer-fed outlet, and in every margin report.
-- The existing indexes lead with location or with date; this one answers
-- "every location's purchases of this product up to this day" directly.
-- ============================================================================

create index stock_movement_product_day_ix
  on app.stock_movement (tenant_id, product_id, business_date);
