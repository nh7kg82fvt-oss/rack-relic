# Chip Rewards pilot

This build keeps checkout closed. Only a one-time listing bonus (500 points) and an optional 24-hour Featured boost (500 points) work before verified purchases. These pilot amounts should be reviewed before public rollout. No shipping credits, cash discounts, payout changes, tokens or wallets.

## Release and verification

- Install the additive Chip migration before exposing the rewards page. Use the existing Supabase project for Rack Relic. The dedicated schema stays out of exposed schemas. Members use chip_account and visitors can read only currently boosted public listing IDs and expiry through chip_featured.
- Run node --test tests/*.test.cjs. To test the migration, install @electric-sql/pglite as a temporary development dependency and run node --test scripts/test-chip-rewards.cjs. The test creates a disposable database and uses no remote credentials.
- On a preview, open /rewards. Check signed-out, private activity and sign-out. Verify only an eligible seller can claim once. Confirm a boost costs 500 and appears in Featured, and price sorting and filters still work. The existing feed loads 100 recent listings. Boosts affect that window only.
- Revert the frontend commit to withdraw the UI. Revoke authenticated execution of chip_account to stop redemptions. Preserve balances and history.

## Order dependency

The live browsing app has no trusted order completion events. No browser, checkout estimate, tracking message, manual sold flag or rehearsal can create a delivery. Leave rack_chip.deliveries empty until there is a verified, server-only integration. It requires a unique stable order line identifier, actual buyer and seller IDs, paid item cents excluding tax and shipping, item snapshot and verified delivery timestamp. Insert once per paid, verified, non-disputed line. Mark voided_at on returns, disputes or refunds before further claims. Prevent out-of-order updates from reopening voided events. Decide partial-refund policy and test event retries before connecting it.

Buyers accrue one point per 20 cents per line, rounded down. Sellers get 250 points for the first qualifying sale. A reversal can leave a negative balance and prevents further boosts until sufficient points accrue. RUN IT AGAIN copies only title, size, category and brand from the buyer's verified snapshot into the existing unsaved private draft editor. No publication or automatic purchase.
