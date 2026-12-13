# Security policy

ArbPulse is an early local paper-mode prototype, not a hardened public service. The 0.1.x prototype is the current development line. No guaranteed security response SLA is offered.

Do not expose the HTTP/WebSocket server to untrusted networks. Never place real credentials in the repository. Use synthetic data for reports and tests.

If GitHub private vulnerability reporting is enabled, use the repository's Security tab to report a vulnerability privately. Otherwise open an issue asking the maintainer for a private reporting channel, without including exploit details, credentials or sensitive data. Do not disclose secrets in a public issue.

If a credential is accidentally committed, revoke or rotate it immediately; deleting the current file alone is insufficient.
