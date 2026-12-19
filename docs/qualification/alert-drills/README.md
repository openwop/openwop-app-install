# Alert drills: this project's results

This directory holds the two-severity alert drills of ADR 1242 (D7, P3): proof
that an install's alerts reach a person, at both severities. Each drill is one
file, `<date>-<pack>.json`. A pack README's `Alerts:` line may say "delivered"
only when it names a drill recorded here.

- **How a drill runs:** a superadmin calls `POST
  /host/openwop-app/data-health/test-alert`, which writes one page line and one
  ticket line. The record gives the time each line was written, when the alert
  metric counted it, and when the incident opened, which is when the email was sent.
- **The sabotage half:** pause the evaluation job and observe the "evaluator
  silent" alert fire, then resume it and observe the recovery.
- **What a record never holds:** an email address, a token or a tenant id.

| Date | Pack | Delivery | Verdict | Page (s) | Ticket (s) | Silence alert | Record |
|---|---|---|---|---|---|---|---|
| 2026-12-18 | gcp | gcp-monitoring | PASS | 259 | 196 | fired 12:25Z, recovered 12:48Z | [2026-12-18-gcp.json](2026-12-18-gcp.json) |
