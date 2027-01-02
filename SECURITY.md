# Security Policy

## Supported Versions

Security fixes are applied to the latest minor of each actively maintained
major line. Older lines are supported on a best-effort basis.

| Version | Supported          |
| ------- | ------------------ |
| 0.16.x  | :white_check_mark: |
| 0.15.x  | :white_check_mark: |
| < 0.15  | :x:                |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues,
pull requests, or the community Discord.**

Report privately through GitHub's private vulnerability reporting:

> **[Report a vulnerability](https://github.com/colyseus/colyseus/security/advisories/new)**
> (Security → Advisories → "Report a vulnerability")

Include, where applicable:

- The affected package and version (e.g. `@colyseus/core@0.16.26`).
- The type of issue (unauthenticated crash/DoS, remote code execution,
  authentication bypass, message-handler abuse, etc.).
- The transport and configuration required to reproduce (default WebSocket
  transport, `uWebSockets.js`, Bun, etc.).
- Step-by-step reproduction, a minimal proof-of-concept, and the observed
  impact (e.g. single frame → worker process crash affecting all connected
  clients).
- Whether the issue is already public and any relevant timeline.

## What to Expect

- **Acknowledgement** of your report within **3 business days**.
- An initial assessment and severity triage within **10 business days**.
- Ongoing updates as a fix is developed, and coordination on a disclosure date.

We follow a coordinated-disclosure model. We ask that you give us a reasonable
window to ship a fix before any public disclosure (typically up to **90 days**,
shorter for actively exploited issues). A GitHub Security Advisory will be
published when a fix is available; because GitHub is a CNA, a CVE ID can be
requested as part of that advisory.

## Scope

In scope: the packages published from this repository (`@colyseus/core`,
`@colyseus/schema`, the transports, and the other first-party `@colyseus/*`
packages).

Out of scope: vulnerabilities in third-party dependencies (please report those
upstream), issues requiring a malicious or misconfigured server operator,
best-practice hardening suggestions with no demonstrated impact, and
denial-of-service that requires privileged network position beyond a normal
client connection.
