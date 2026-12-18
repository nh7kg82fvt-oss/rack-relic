# Chip Rewards pilot

The browsing release shows a practice experience. Keep account rewards and checkout disabled. Practice points have no cash value or conversion to tokens. Listing bonuses, orders, sales and ranking boosts are examples. The separate test below uses only two disposable recipients.

## Explore the dashboard

Open the protected deployment at `/rewards`. The Buyer and Seller buttons switch between two fictional customers. Neither view uses a signed-in customer’s details. Balances and history are derived from the same practice events.

| Sample customer | Available Chip points | Pending Chip points | Earlier Devnet credit |
| --- | ---: | ---: | ---: |
| Buyer | 320 from a $64 purchase | 180 for a $36 bag | 50 test $RUNIT |
| Seller | 500 for a first photo listing | 250 for a first eligible sale | 50 test $RUNIT |

- Select **View pending** and expand the bag transaction for the reason. In **Try it out**, use **Clear hold** to model the end of its return window. The buyer now has 500 points and the seller has 750 if the bag was the first completed sale. **Cancel order** during the hold awards nothing. These controls model eligibility locally and cannot verify a real delivery.
- Use **Refund bag** after release, or try a boost first. A boost can spend only available points. Reversals can make a balance negative. A second verified sale never doubles the first-sale bonus. The bonus remains until the last qualifying sale reverses.
- Each transaction expands to show the event and calculation or receipt. Use the **Chip points**, **$RUNIT** and **Pending** filters to review the same history. Test tokens and points are tracked independently. The token total sums verified test receipts for the sample profile, with no wallet read or exchange rate. A confirmed pending status is excluded from that total through connection interruptions.
- The opening 50 per profile comes from the separate December 18 QA receipt linked below. The hosted order can add 50 per profile once. Both receipts refer to the same two test recipients and mint, with different signatures. Simulations never increase this total.
- **Reset points** or leaving the page restores both practice ledgers. No customer data is stored. Resetting or returning before a queued order submits clears that queue. An already submitted or finalized transfer remains independent of local practice changes.

## Replay the $50 order without sending anything

Open the protected deployment directly at `/rewards?replay=sneakers-01`. Switch between the buyer and seller, filter history or expand a transaction. This snapshot has no order controls, no rewards API calls and no customer data. The top card shows the simulated total and the earlier confirmed amount separately. Only confirmed transfers have Explorer receipts. The snapshot stays fixed even if the separate preview transaction is later used.

| Sample customer | Available points | Pending points | Test $RUNIT confirmed in this snapshot | Simulated total |
| --- | ---: | ---: | ---: | ---: |
| Buyer | 570 | 180 | 50 | 100 |
| Seller | 750 | 0 | 50 | 100 |

The buyer earns 250 points on the sneakers at 5 per dollar. The seller earns a single 250-point first-sale bonus. The bag is still on hold and can no longer earn a duplicate first-sale bonus. Chip points stay off-chain.

For a fresh read-only check, run `node scripts/simulate-chip-order.cjs` with `jsdom` 26.1.0, `@solana/web3.js` 1.98.4 and `@solana/spl-token` 0.4.14 available locally. The script clicks the local practice button in memory and invokes Devnet's simulator with two unsigned test transfers. It checks the network, mint, recipients, projected balances and unchanged account balances. It cannot sign or broadcast. It excludes signing, the hosted nonce, and checkout. It stops if the original test balances have changed. The December 18 check at Devnet slot 534370991 projected 100 tokens per recipient with 50 actually held by each before and after.

## Try the connected preview

1. Open the protected preview for the `chip-rewards-practice-and-reversals` branch and go to `/rewards`. Use the deployment URL. Confirm the Solana Devnet message appears below the sneaker example.
2. In the **Buyer** view, choose **+250 pts** for **Buy $50 sneakers**. This models a completed purchase with delivery and the return hold already cleared. The +250 points are local to the exercise. The preview sends one pre-authorized transaction with 50 test RUNIT for each of the fixed buyer and seller. These are independent outcomes.
3. Wait for confirmation. The Explorer link appears only after both transfers have finalized and all three ledger changes match. If confirmation is delayed, use **Check again**. The link opens Solana Devnet.
4. All testers share one fictional order, `sneakers-01`. When it is already confirmed, the receipt is shown instead of sending again. Resetting the page or returning the sneakers only changes the local points exercise. Switching views leaves both accounts intact. A practice return cannot reverse a finalized transfer. Other listings, real purchases, payment events and the bag example cannot initiate this transfer.

## How the test stays isolated

- This branch uses a dedicated Devnet mint representing the 100 million test rewards only. Minting is disabled. Its balance, recipient accounts and nonce are separate from production. No mainnet endpoints, private keys or order data are provided to the site.
- The branch-specific preview secret `CHIP_DEVNET_ORDER_V1` holds one signed packet, never a key. Its digest, accounts, expected signature and synthetic memo are pinned by `server/chip_sneakers.json`. The API will only submit those bytes on the exact Devnet network. It refuses caller-selected amounts, accounts, queries and payloads. A durable nonce is advanced in the same transaction, making duplicate submissions harmless across workers. If submission is uncertain, reconcile the pinned signature before issuing any replacement.
- Keep Vercel deployment protection and system variables enabled. Only the configured preview host or its branch alias works. A missing or invalid configuration leaves the exercise points-only. The private practice endpoint does not authenticate orders for a production system. Keep this feature out of a production release.
- Disable the demo by removing its preview variable and retiring existing preview deployments that still have it. This cannot revoke a signed packet already in circulation. Never commit a signed packet. A new test requires a fresh nonce value, a newly reviewed order and a new signed packet.
- Test the handlers with `node --test tests/chip*.test.cjs`. Tests mock the RPC. The separate QA check clicked the practice action in a local DOM with Solana Devnet connected and verified a [finalized test transfer](https://explorer.solana.com/tx/nYMqo2ZLDPsYP6rwitvsUEgFJ5WuHfbU6Gh43speryeGBK7DXr1BCZ9vvtwrkCwnGUaM8Evz5cWz4KQ2yWT3i8P?cluster=devnet). It used a separate packet from the hosted example.

## Try the ledger offline

- From the repository root, run `node --test tests/*.test.cjs` for dashboard logic, browsing and checkout regression coverage.
- With `jsdom` 26.1.0 available as a development dependency, run `node --test scripts/test-chip-dashboard.cjs`. The browser tests intercept every request. They check both profiles, holds, pending credits, retries, returns, resets and transaction filters without submitting a transaction.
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

The test ledger keeps the original seller bonus in history. A refund of the last qualifying sale adds a separate −250 entry. A new qualifying sale can earn the bonus again. Neither retries nor multiple eligible sales stack the bonus. The private preview also distinguishes saved drafts from published listings and explains which rewards are samples.

The scripts target an empty disposable database. The test schema rejects deletion of accounts with a delivery history to protect the other member's records. Design and test a way to close accounts and remove identifying details while retaining necessary ledger records before any member pilot. An installed version of the old schema would require a separate migration and reconciliation.

## Delivery events in the test database

The browsing site has no trusted order-completion source. Leave the ledger disconnected. The internal functions in `20261218000200_chip_delivery_events.sql` use the private schema created by `20261218000100_chip_rewards.sql`. No external role is newly granted access. Browser users cannot call the writers or read the event tables. No browser, checkout estimate, tracking message, manual sold flag or rehearsal can verify a delivery.

A future server adapter must check the authoritative paid amount, distinct eligible parties, verified delivery, hold expiry and dispute status. It must obtain the original item snapshot and stable order-line key from the order system. The database cannot authenticate the source of those inputs. Process one line per transaction. Use the same original values and timestamps on every retry.

- `rack_chip.record_delivery(line, buyer, seller, cents, title, brand, size, category, delivered, eligible)` accepts a delivered item after its return hold. Both times must have passed. The delivery must precede or equal final eligibility. Use an opaque, stable key of 1–200 non-whitespace printable characters. The function returns `recorded`, `duplicate` or `voided`. A conflicting replay raises an error for investigation.
- `rack_chip.void_delivery(line, reason)` accepts `refund`, `return` or `dispute`. It retains the first reversal even if the delivery has yet to arrive. Retrying leaves the original reason and timestamp intact. A late delivery cannot restore the reward.
- For this experiment a reversal applies to the whole item. Hold partial refunds and resolved disputes for review. There is no automatic reinstatement.

## Before any account rollout

Keep the private schema outside exposed schemas. Review the proposed amounts, settlement and return rules, partial refunds, dispute handling and account deletion behavior. Test concurrent deliveries, reversals and redemptions against a multi-session staging database. The single-connection local test cannot verify that concurrency.

Verify `chip_account` shows private activity only to its owner and that sign-out clears the page. Check `chip_featured` returns only public listing IDs and expiry. Boosts affect only the 100 recent listings loaded into the feed. Confirm price sorting and filters still work. Keep deployment and database activation separate from this offline test. To withdraw a future pilot, turn off the UI and revoke authenticated execution of `chip_account` while preserving balances and history.
