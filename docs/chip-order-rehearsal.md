# Rack Relic and Chip Rewards checkout rehearsal

This draft builds on the private order work in #27. Checkout, payouts and member rewards stay off. Keep these SQL fixtures out of hosted migrations. The tests use an in-memory database and synthetic service responses. They make no real purchases, label requests, tax filings, wallet calls or payouts.

## What happened in the practice sale

| Stage | Result |
| --- | --- |
| Jacket reserved | $25.00 item + $2.25 buyer fee + $5.00 sample shipping + $3.27 sample tax = $35.52. The tax amount is a fixture. |
| Seller approval pending | The test checkout API returns 409 and the original order ID. Approval lets the buyer continue that same order. |
| Payment confirmed | Both points balances stay at zero. A repeat notification creates no second payment. |
| Delivered, still on hold | No points post. This test accelerates the rewards hold to one second. That setting has no bearing on payout timing. |
| Hold over and evidence matches | The buyer earns 125 points on the item price. The seller receives a first-sale bonus of 250 points. Only the buyer can reuse the original item details for a resale draft. |
| Refund requested | The order goes to review. No second credit is possible. The existing balance remains unchanged until the outcome is known. |
| Matching full refund confirmed | Both balances return to zero. Both histories retain the original and reversing entries. Resale eligibility ends. Replaying the refund has no effect. |

The quoted fee on new reservations is 5% of item subtotal plus $1 once. Older orders keep their original prices. A conflicting stored fee blocks the quote or checkout retry before any provider call. A missing seller approval has a dedicated database error code on the dispatch operation. A conflicting approval, an unknown failure or an old generic database error cannot masquerade as pending approval.

## Reproduce in isolation

Use the repository's pinned development dependencies. From the repository root run

```sh
node --test tests/buyer-fee-v3.test.cjs tests/fee-policy-sql.test.cjs tests/fee-policy-v3-db.test.cjs tests/payment-journey-acceptance.test.cjs tests/shipping-journey-acceptance.test.cjs tests/test-startup-policy.test.cjs
```

The test initializes only disposable tables. The two dated Chip files in `supabase/test/chip` are snapshots of #42 at `f4fbb3d125aefc6c448481a535d9598225d49107`. Compare them with the canonical Chip migrations before future testing. Never run both copies. The test uses the original seller cost and payment fixtures for compatibility. Those fixtures model a different funds flow from the proposed seller-paid direct charges. Passing the test provides no evidence about the real provider fee schedule, who ultimately pays, or withdrawal controls.

The test runner calls the private reconciliation function with an order ID. No public route or background process invokes it. A missing or contradictory record results in no new credits. The original catalog supplies title and price. Brand, size and category are synthetic fixture inputs until the order system stores them. The carrier label and event are simulated. A fresh matched delivery, cleared risk checks, financial evidence, seller approval and a completed rewards hold are required. The full-refund path uses matching charge and payment IDs and a reconciled amount. Review status does not freeze points already posted. The separate $RUNIT prototype is outside this flow.

## Remaining launch checks

1. Reconcile #25, #27, #40 and #42 with the current browsing site in a private environment. Confirm that the test account, database, file storage, emails, webhooks, payment and shipping settings all point to isolated test services. Keep customer records out of all rehearsals.
2. Confirm the seller-paid Stripe setup and test each charge, refund and fee on a connected test seller. Verify that neither Instant Payouts nor the dashboard or API permits early withdrawal. Release only after two business days from verified delivery, with an extended hold during disputes. Version 3 settlement intentionally remains disabled. Verify the $200 all-in ceiling and the one-unsettled-order limit across all sellers.
3. Complete seller onboarding, buyer reservation and cancellation, approval notices and resumption, taxes and reversals, shipping labels, reliable tracking, pickup verification, status messages and failed-event retries. Test the exact amounts settled and reconcile every entry.
4. Rehearse returns, partial refunds, disputes and chargebacks, along with support escalation, moderation, alerts and failed deliveries. Confirm eligibility and guardian rules, fees, return terms and privacy disclosures. Rehearse restoring the database and uploaded photos separately and closing checkout without stranding paid orders.
5. Define the actual Chip return window and partial-refund rules. Add a trusted event processor with retries, a saved source for original item attributes, review holds on affected balances and abuse protection. Verify account isolation, sign-out and simultaneous redemptions. Test account closure with appropriate data removal while preserving the other member's history. The sample schema temporarily blocks deletion of accounts linked to deliveries.
6. Rehearse the full sequence again with two separate test accounts. Keep public launch, real payments and member rewards subject to separate approval. Rack Relic and Chip points can run without cryptocurrency.
