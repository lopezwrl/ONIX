---
name: responsive-layout-master
description: Bulletproof fluid responsiveness across all viewports (320px mobile, tablet, desktop, and 4K ultrawide) with zero horizontal overflow.
---
# Bulletproof Multi-Screen Responsiveness

## 1. Fluid Grids & Zero Overflow
- Never use rigid pixel widths on containers; use w-full paired with max-w-* and fluid CSS Grid (grid-cols-[repeat(auto-fit,minmax(min(100%,280px),1fr))]).
- Always apply min-w-0 and reak-words / 	runcate on Flex and Grid children to prevent long strings or URLs from causing horizontal scroll.
- Enforce max-w-full h-auto on all media, SVGs, and canvas elements.

## 2. Mobile Ergonomics & Viewport Safety
- Design Mobile-First (320px baseline) and scale up cleanly at sm (640px), md (768px), lg (1024px), and xl (1280px).
- Use min-h-dvh instead of 100vh and respect env(safe-area-inset-*) so mobile browser bars never clip bottom actions.
- Enforce minimum 44x44px touch targets and gap-2 minimum separation between interactive controls on touch devices.

## 3. Adaptive Navigation & Data Views
- Collapse desktop sidebars into slide-over drawers or bottom action bars below lg (1024px).
- Transform multi-column data tables into stacked mobile summary cards below md (768px) instead of forcing horizontal table scrolling.
- Constrain ultrawide screens (>1536px) with centered containers (max-w-7xl mx-auto) so content never stretches uncomfortably.
