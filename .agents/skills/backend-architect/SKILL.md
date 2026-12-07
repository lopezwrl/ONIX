---
name: backend-architect
description: Production-grade API design, database schema optimization, and strict validation.
---
# Backend Architecture Standards
- Enforce strict schema validation on all API inputs and environment variables.
- Prevent N+1 database queries; use proper indexing, pagination, and transactions.
- Return consistent HTTP status codes and structured error payloads without leaking stack traces.
