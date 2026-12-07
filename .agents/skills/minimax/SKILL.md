---
name: minimax
description: Minimal context reading and targeted file edits to reduce input token usage.
---
# Minimax Context Efficiency
- Read only the exact lines or target functions required. Never read full files unless requested.
- Apply surgical diffs/edits instead of rewriting whole files.
- Batch terminal commands together to minimize round-trips.
