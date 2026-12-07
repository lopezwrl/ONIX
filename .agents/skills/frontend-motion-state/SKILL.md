---
name: frontend-motion-state
description: Optimistic UI updates, clean state management, and zero-jank responsive states.
---
# Frontend State & UX Standards
- Implement explicit loading (skeletons), empty, and error states for every async view.
- Use optimistic UI updates for mutations and debounce search/filter inputs.
- Keep component state local; lift state only when shared across sibling branches.
