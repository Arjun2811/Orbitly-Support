---
title: Enterprise Guide — SAML SSO and SCIM Provisioning
category: guide
tiers: [enterprise]
updated: 2026-05-18
---

# Enterprise Guide — SAML SSO and SCIM Provisioning

This guide is for Enterprise workspace administrators.

## Configuring SAML SSO

1. In Orbitly, open Admin Console → Security → Single Sign-On and click **Add SAML connection**.
2. Copy the Orbitly ACS URL and Entity ID into your identity provider (Okta, Microsoft Entra ID, Google Workspace, or any SAML 2.0 IdP).
3. Upload the IdP metadata XML, or paste the SSO URL and X.509 signing certificate.
4. Map the `email` attribute (required) and optionally `firstName`, `lastName`, and `groups`.
5. Click **Test connection** with an admin account before enforcing SSO.
6. Enable **Enforce SSO** to require all members on verified domains to sign in through the IdP. Keep at least one break-glass admin with password login.

## Domain verification

SSO enforcement requires verifying ownership of each email domain by adding a TXT record to DNS. Verification normally completes within 15 minutes but can take up to 24 hours.

## SCIM user provisioning

Generate a SCIM token in Admin Console → Security → Provisioning. SCIM 2.0 supports create, update, deactivate, and group push. Deactivated users are suspended, not deleted, and their seats are released at the next renewal.

## Troubleshooting

- **"Invalid signature"**: the IdP certificate was rotated; upload the new certificate.
- **Users land on a blank page after login**: the `email` attribute is missing or not mapped.
- **SSO configuration is locked**: SSO changes are disabled while the contract is expired or in grace period.
