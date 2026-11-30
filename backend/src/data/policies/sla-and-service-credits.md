---
title: Enterprise SLA and Service Credits
category: sla
tiers: [enterprise]
updated: 2026-06-30
---

# Enterprise SLA and Service Credits

## Uptime commitment

Enterprise customers receive a monthly uptime commitment of **99.95%**, measured per calendar month across the core API and web application. Scheduled maintenance announced at least 72 hours in advance is excluded from the calculation.

## Service credit schedule

If monthly uptime falls below the commitment, the customer is eligible for a service credit as a percentage of that month's subscription fee:

| Monthly uptime | Service credit |
| --- | --- |
| 99.0% to < 99.95% | 10% |
| 95.0% to < 99.0% | 25% |
| < 95.0% | 50% |

Service credits are capped at 50% of the monthly fee. Credits must be requested **within 30 days** after the end of the affected month. Credits are applied to the next invoice and are not paid out in cash.

## Who can apply SLA credits

SLA credits are validated against the status-page incident log. The support agent may **apply a service credit directly** for Enterprise accounts with an **active** contract when the request references a published incident from the status page. Contracts with status **past_due** or **expired** are not eligible for SLA credits.

## Severity definitions and response targets

- **Severity 1** — production down or major data access failure: 1-hour first response, 24/7.
- **Severity 2** — major feature degraded with no workaround: 4-hour first response, 24/7.
- **Severity 3** — minor issue or workaround available: 1 business day.
- **Severity 4** — question or feature request: 2 business days.

Severity 1 incidents for Enterprise accounts must be escalated to a human on-call engineer immediately.
