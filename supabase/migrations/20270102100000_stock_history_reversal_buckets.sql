-- Stock History: a reversal gets its own column instead of being netted into the original one.
-- Reason (business owner, 2027-01-02): a duplicate October GRN reversed in December made December
-- "Inward" read 574 MT while AC01 showed 609 MT. Opening/closing and the ledger are unchanged.
-- P562/P564/P566 stay where they are (opening-stock source rows), P271/P272 already have their own column.
ALTER TABLE erp_inventory.stock_history_bucket_map
  DROP CONSTRAINT IF EXISTS stock_history_bucket_map_bucket_code_check;
ALTER TABLE erp_inventory.stock_history_bucket_map
  ADD CONSTRAINT stock_history_bucket_map_bucket_code_check
  CHECK (bucket_code = ANY (ARRAY['INWARD','INWARD_REV','PARTIAL_REV','CONS','CONS_REV','SALE_DISPATCH',
                                  'SALE_DISPATCH_REV','PID','QA','REJECT','RETURN','RETURN_REV','RTV','RTV_REV',
                                  'SCRAP','SCRAP_REV','REPROCESS','TRANSFER']));

UPDATE erp_inventory.stock_history_bucket_map SET bucket_code = 'INWARD_REV' WHERE movement_type_code = 'P102';
UPDATE erp_inventory.stock_history_bucket_map SET bucket_code = 'CONS_REV' WHERE movement_type_code = 'P262';
UPDATE erp_inventory.stock_history_bucket_map SET bucket_code = 'SALE_DISPATCH_REV' WHERE movement_type_code = 'P602';
UPDATE erp_inventory.stock_history_bucket_map SET bucket_code = 'RETURN_REV' WHERE movement_type_code IN ('P652','P654','P656','P658');
UPDATE erp_inventory.stock_history_bucket_map SET bucket_code = 'RTV_REV' WHERE movement_type_code IN ('P123','P125');
UPDATE erp_inventory.stock_history_bucket_map SET bucket_code = 'SCRAP_REV' WHERE movement_type_code IN ('P552','P554','P556');
