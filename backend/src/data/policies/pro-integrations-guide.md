---
title: Pro Guide — Premium Integrations and Automation Quotas
category: guide
tiers: [pro, enterprise]
updated: 2026-08-03
---

# Pro Guide — Premium Integrations and Automation Quotas

This guide covers features available to Pro and Enterprise workspaces.

## Connecting premium integrations

Premium integrations (Salesforce, Jira, NetSuite) are available on Pro and Enterprise. To connect one, go to Workspace Settings → Integrations, select the app, and authorize with an account that has API access in the target system. Each workspace can hold up to 20 active premium connections.

If a Salesforce connection shows **"token expired"**, reconnect it from the integration card; Salesforce refresh tokens are revoked whenever the Salesforce user's password changes.

## Automation-run quotas

Pro workspaces include 25,000 automation runs per month. Usage is visible in Workspace Settings → Usage. When usage reaches 80%, workspace admins receive an email alert. Above 100%, new runs are queued for up to 72 hours.

To raise the quota, purchase an add-on pack of 10,000 runs for $15. Add-on runs do not roll over to the next month.

## Rate limits for the Orbitly API

Pro workspaces may call the public API at up to 600 requests per minute; Enterprise workspaces at 3,000 requests per minute. Exceeding the limit returns HTTP 429 with a `Retry-After` header.
