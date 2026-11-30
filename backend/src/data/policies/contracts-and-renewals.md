---
title: Contracts, Renewals and Past-Due Accounts
category: contracts
tiers: [pro, enterprise]
updated: 2026-09-12
---

# Contracts, Renewals and Past-Due Accounts

## Contract statuses

Every paid account has a contract status:

- **active** — in good standing; all features and self-service actions available.
- **past_due** — an invoice is unpaid more than 7 days after its due date.
- **expired** — the term ended without renewal; the account is in a 30-day grace period.
- **suspended** — past_due for more than 30 days, or the grace period ended.

## Past-due accounts

When a Pro or Enterprise account becomes **past_due**, the workspace stays fully functional for 30 days. During that time, the agent must not issue refunds, credits, or discounts, and must not perform plan upgrades. The agent may help the customer update their payment method and may resend the outstanding invoice. Once payment clears, the status returns to active within 1 hour.

## Expired contracts and the grace period

Enterprise contracts that expire enter a **30-day grace period** during which the workspace remains available but SSO configuration changes, new seat additions, and SLA credits are disabled. Renewal must be processed by the Account Manager. The agent should create a renewal ticket and tell the customer the number of grace days remaining.

## Automatic renewal

Pro annual and monthly plans renew automatically. Enterprise contracts renew automatically **only** if the MSA contains an auto-renew clause; otherwise they expire at the end of the term. Customers receive renewal reminders at 60, 30, and 7 days before renewal.

## Seat changes mid-contract

Enterprise customers may add seats at any time at the contracted per-seat price, prorated to the end of the term. Seats cannot be removed mid-term; reductions take effect at renewal.
