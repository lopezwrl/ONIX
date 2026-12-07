---
name: token-sniper
description: Strict token budget enforcement via line-range reads and diff-only outputs.
---
# Token Sniper Rules
- Never read entire files over 100 lines; use search/grep to find target line ranges first.
- Never output full file contents in chat; output only unified diffs or exact changed blocks.
- Suppress verbose terminal logs (pipe to tail/head or filter errors only).
