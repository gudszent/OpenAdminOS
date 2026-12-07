---
title: "Sign-in failure explainer"
description: "Clusters recent failed sign-ins by error, app, user, client app, Conditional Access status, and location signals."
---


# Sign-in failure explainer

Clusters recent failed sign-ins by error, app, user, client app, Conditional Access status, and location signals.

## Classification

| Field | Value |
| --- | --- |
| Agent ID | `sign-in-failure-explainer` |
| Version | `1.3.0` |
| Mode | `read` |
| Tier | `agent` |
| Category | `policies` |
| Required Entra tier | `p1` |
| Preferred model | `llama3.1:8b` |
| Minimum app version | `0.8.2-nightly.20261205165905` |
| Author | OpenAdminOS · verified |
| Last changed | 2026-12-05 · `d9f5b536` |

## Execution

This agent runs through the host-side Agent Template interpreter.

## Tenant Data Access

| Step | Graph call | Scopes |
| --- | --- | --- |
| Load recent failed sign-ins | `GET /auditLogs/signIns` | `AuditLog.Read.All` |

## Graph Scopes

- `AuditLog.Read.All`

## Write Behavior

This is a read-only agent. It does not declare write operations.

## LLM Use

| Step | Settings |
| --- | --- |
| Cluster failures by likely root cause | temperature 0.2 · max tokens 600 |

## Settings

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `windowHours` | integer | `24` | Sign-in failures from this many hours back are read. Entra keeps sign-in logs for 7 to 30 days, depending on the license. |

## Source

- [Agent source](https://github.com/OpenAdminOS/OpenAdminOS/tree/main/agents/sign-in-failure-explainer)
- [Manifest](https://github.com/OpenAdminOS/OpenAdminOS/blob/main/agents/sign-in-failure-explainer/manifest.yaml)
