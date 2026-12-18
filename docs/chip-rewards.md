# Chip Rewards pilot

The browsing release shows a practice experience. Keep account rewards and checkout disabled. No real listing bonus, ranking boost, purchase, payout, wallet or token transfer occurs in practice. The rules below describe an isolated points experiment. Points have no cash value or conversion to crypto.

## Try the ledger offline

- From the repository root, run `node --test tests/*.test.cjs` for browsing and checkout regression coverage.
- Make `@electric-sql/pglite` available as a temporary development dependency, then run `node --test scripts/test-chip-rewards.cjs`. Tested with version 0.6.3. The script creates an in-memory PostgreSQL database with fictional users and listings, loads both Chip migrations and closes it after the tests. It never connects to the live database.
- The cases cover login permissions, valid and invalid listings, boost expiry, delivery eligibility, conflicting retries, buyer-only resale details, reversals arriving in either order and insufficient balances.

## Proposed points rules

| Event | Points | Conditions |
| --- | ---: | --- |
| Listing bonus | +500 | Claim once per member with a published, active listing that has a photo. |
| Verified purchase | +1 per 20 cents | Round down on each paid item. Exclude shipping, tax and fees. A $10.19 item earns 50 points. |
| First verified sale | +250 | Award once across all currently eligible sales. Remove if all qualifying sales are reversed. |
| Featured listing boost | −500 | Requires sufficient balance and an eligible listing in the current feed. Lasts 24 hours. No repeat boost while active. |

A full reversal removes eligibility and reverses purchase points, even after spending. A negative balance prevents boosts until the member has 500 points again. RUN IT AGAIN uses only the buyer’s current eligible title, size, category and brand. The buyer must add fresh photos and details before saving a private draft.

## Delivery events in the test database

The browsing site has no trusted order-completion source. Leave the ledger disconnected. The internal functions in `20261218000200_chip_delivery_events.sql` use the private schema created by `20261218000100_chip_rewards.sql`. No external role is newly granted access. Browser users cannot call the writers or read the event tables. No browser, checkout estimate, tracking message, manual sold flag or rehearsal can verify a delivery.

A future server adapter must check the authoritative paid amount, distinct eligible parties, verified delivery, hold expiry and dispute status. It must obtain the original item snapshot and stable order-line key from the order system. The database cannot authenticate the source of those inputs. Process one line per transaction. Use the same original values and timestamps on every retry.

- `rack_chip.record_delivery(line, buyer, seller, cents, title, brand, size, category, delivered, eligible)` accepts a delivered item after its return hold. Both times must have passed. The delivery must precede or equal final eligibility. Use an opaque, stable key of 1–200 non-whitespace printable characters. The function returns `recorded`, `duplicate` or `voided`. A conflicting replay raises an error for investigation.
- `rack_chip.void_delivery(line, reason)` accepts `refund`, `return` or `dispute`. It retains the first reversal even if the delivery has yet to arrive. Retrying leaves the original reason and timestamp intact. A late delivery cannot restore the reward.
- For this experiment a reversal applies to the whole item. Hold partial refunds and resolved disputes for review. There is no automatic reinstatement.

## Before any account rollout

Keep the private schema outside exposed schemas. Review the proposed amounts, settlement and return rules, partial refunds, dispute handling and account deletion behavior. Test concurrent deliveries, reversals and redemptions against a multi-session staging database. The single-connection local test cannot verify that concurrency.

Verify `chip_account` shows private activity only to its owner and that sign-out clears the page. Check `chip_featured` returns only public listing IDs and expiry. Boosts affect only the 100 recent listings loaded into the feed. Confirm price sorting and filters still work. Keep deployment and database activation separate from this offline test. To withdraw a future pilot, turn off the UI and revoke authenticated execution of `chip_account` while preserving balances and history.
