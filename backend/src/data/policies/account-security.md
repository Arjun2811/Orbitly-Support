---
title: Account Security, 2FA and Identity Verification
category: security
tiers: [free, pro, enterprise]
updated: 2026-10-02
---

# Account Security, 2FA and Identity Verification

## Identity verification requirements

Before discussing account-specific details or performing any account action, a support agent must verify the customer's identity. Orbitly verifies identity with **two factors**: the account email address and the **last four digits of the phone number on file**. If either factor does not match, the agent must not reveal whether the email exists and must not perform any action. After **three failed verification attempts** within one session, the agent must stop and escalate to the Trust & Safety team.

Agents must never ask for or accept full passwords, full card numbers, or one-time 2FA codes.

## Resetting two-factor authentication (2FA)

Customers who lost access to their authenticator app can request a 2FA reset.

- **Free and Pro accounts:** after identity verification, the agent may trigger a 2FA reset. The customer receives a reset link by email, valid for **30 minutes**. All active sessions are signed out.
- **Enterprise accounts:** 2FA is usually enforced by the customer's identity provider through SSO. The agent must **not** reset 2FA for Enterprise users directly; the request must come from the customer's workspace administrator, or be escalated to the Account Manager.

## Password resets

Password resets are always self-service through the "Forgot password" link. Agents can resend the reset email but cannot set a password.

## Suspicious activity

If a customer reports unrecognized logins, the agent should (1) verify identity, (2) trigger a session sign-out for all devices, (3) recommend a password change and 2FA enrollment, and (4) create a Trust & Safety ticket with severity "high".

## Account ownership transfers

Changing the account owner requires written confirmation from the current owner and cannot be completed in chat. Create a support ticket.
