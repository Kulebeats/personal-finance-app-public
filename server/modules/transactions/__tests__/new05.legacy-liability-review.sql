-- NEW-05 operator review draft for ec652ec29f9aca9ad642bd7c5a7b2f281ec187f9.
-- Bind $1 to the explicit, authorized household UUID.
WITH household_rows AS (
  SELECT
    a.id AS account_id,
    t.id AS transaction_id,
    a.is_asset,
    a.type IN ('credit', 'loan', 'mortgage', 'other_liability') AS type_is_liability,
    a.currency AS account_currency,
    t.currency AS transaction_currency,
    t.posting_mode,
    t.posted_account_is_asset,
    t.posted_balance_delta
  FROM public.transactions AS t
  JOIN public.accounts AS a
    ON a.id = t.account_id
    AND a.household_id = t.household_id
  WHERE t.household_id = $1::uuid
), classified AS (
  SELECT
    account_id,
    transaction_id,
    array_remove(ARRAY[
      CASE
        WHEN posting_mode IS NULL AND posted_account_is_asset IS NULL AND posted_balance_delta IS NULL
          THEN 'RECEIPT_ABSENT'
        WHEN posting_mode IS NULL OR posted_account_is_asset IS NULL OR posted_balance_delta IS NULL
          THEN 'RECEIPT_INCOMPLETE'
      END,
      CASE WHEN is_asset = type_is_liability THEN 'CURRENT_TYPE_CLASS_CONFLICT' END,
      CASE
        WHEN account_currency IS NULL OR account_currency !~ '^[A-Z]{3}$'
          OR transaction_currency IS NULL OR transaction_currency !~ '^[A-Z]{3}$'
          THEN 'STORED_CURRENCY_MISSING_OR_INVALID'
        WHEN transaction_currency <> account_currency THEN 'STORED_CURRENCY_MISMATCH'
      END,
      CASE
        WHEN posted_account_is_asset IS DISTINCT FROM is_asset
          AND posted_account_is_asset IS NOT NULL
          AND transaction_currency ~ '^[A-Z]{3}$'
          AND posted_balance_delta::text NOT IN ('NaN', 'Infinity', '-Infinity')
          AND (posting_mode = 'posted' OR (posting_mode = 'history_only' AND posted_balance_delta = 0))
          THEN 'RECEIPT_CLASS_DIFFERS_FROM_CURRENT'
      END
    ], NULL::text) AS reasons
  FROM household_rows
  WHERE NOT is_asset OR type_is_liability
)
SELECT account_id, transaction_id, reasons
FROM classified
WHERE cardinality(reasons) > 0
ORDER BY account_id, transaction_id;
