# NEW-13F: migration 0067 preservation rehearsal (7 Dec 2026)

Migration `0067_new13f_goal_link_fx_rate_width` widens
`transaction_goal_links.fx_rate` from `numeric(20,10)` to `numeric(30,12)`. This
rehearsal shows that existing link history survives the change unchanged in value,
and that the new writer then stores rates the old column could not hold.

The operator script, its two spec files, the run's receipts and logs are kept with
the coordinator's evidence, outside this repository. They are identified here by
SHA-256 only. Nothing in this rehearsal is imported by the application, the server
suites or CI.

## Steps

1. **Sealed inputs.** The operator verified the sealed input receipt and the
   0066-to-0067 loader-pair receipt and their archives before doing anything else.
   It also verified the baseline head `9b128014c` and the candidate head
   `37274616d` (tree `de34d042`).
2. **Ownership proof.** It then proved, before any mutation, that the PostgreSQL 18
   cluster was the run's own. It compared the data directory, the pg_control
   system identifier from disk and from the server, and an owner marker file read
   back through the server, and would have refused otherwise.
3. **Fresh marked database.** It created one new disposable `pfa_ci_…_test`
   database carrying the synthetic-test marker.
4. **0066 bootstrap.** It applied the sealed migration set up to 0066 with the
   normal drizzle migrator. The ledger had exactly 64 entries and `fx_rate` was
   `numeric(20,10)`.
5. **Old-writer seed.** It ran the old signed routes from a clean detached baseline
   worktree. These wrote three goal links: two with a rate and one without.
6. **Apply 0067.** It applied the sealed 0067 set. The ledger then had 65 entries,
   its first 64 byte-identical, with 0067 appended (hash `5963c27d…`,
   `when` 1796676951010).
7. **Comparisons.**
   - Only the type of `fx_rate` changed in the catalog.
   - Every related row was unchanged: households, members, accounts, transactions,
     goals, contributions, activity, audit, outbox, overrides and rates.
   - The stored rates kept their values:
     - `24.3312345600` became `24.331234560000`;
     - `2.1250000000` became `2.125000000000`;
     - `NULL` stayed `NULL`.
8. **New-writer check.** It ran the candidate's signed routes after 0067.
   - They stored the 12-place rate `2.124999999999` and the 11-digit rate
     `12345678901.123456780000`.
   - The historical links stayed unchanged.
   - Unlinking a historical link reversed exactly its stored amount.
9. **Receipts before cleanup.** It wrote and fsynced the receipt, and only then
   dropped the marked database. The cleanup was recorded in a separate receipt.

Verdict: **PASS**.

## Hashes (SHA-256)

| Item | SHA-256 |
| --- | --- |
| Run receipt | `ddbe21b9e9736ab80ca4a748d8d67b6dbe2eb6f95ce7bea5eac8fd359be006b3` |
| Cleanup receipt (database dropped) | `63f6ba5c3b993a14bcc96604861c425d001984de6848ad96433a32ab28acf591` |
| Target manifest | `9a9371d47e3f36faa0e8adc24a5c7b8f1713656eda4229497356245ac93be8ef` |
| Operator (v2) | `70e6a8a146614386b4129e289291f49d2a4329909697536a4b49a982ad99935f` |
| Old-writer seed spec | `28a8902a5f82c374946fef689750e8f3e58f3078be829ee3950ab47cb82aea78` |
| New-writer check spec | `af7fca67d87011fe09604c728314f9cb1e5b6401abcef51501f45e7a12d73b42` |
| Sealed input receipt | `f67be4246a93669293db40d493fd8b89a0cc081566c9bf477a73dc1228a75ffd` |
| Loader-pair receipt | `8cf4b7f31025c250c8d04c62690d9fffde4a4ef92ad94aa911e195685461a4c3` |

An earlier v1 operator (`C582EBBA…`) was held at review and never run.
