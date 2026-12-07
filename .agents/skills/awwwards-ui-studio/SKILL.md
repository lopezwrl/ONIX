---
name: awwwards-ui-studio
description: Studio-grade, award-winning UI/UX design system with precision typography, Bento layouts, depth hierarchy, and tactile micro-interactions.
---
# Studio-Grade UI/UX Design Standards

## 1. Visual Hierarchy & Surface Depth
- Build layered surfaces using subtle elevation and 1px hairline borders instead of heavy drop shadows or thick outlines.
- Maintain strict visual restraint: 1 primary brand accent color, 1 semantic status palette (emerald/amber/rose), and 90% neutral monochromatic surfaces.
- Use modern Bento grids and asymmetric proportions for dashboards rather than repetitive equal-width cards.

## 2. Precision Typography & Data Display
- Apply tight letter-spacing (	racking-tight) on headings and crisp line-heights (leading-relaxed) on body copy.
- ALWAYS enforce 	abular-nums (ont-variant-numeric: tabular-nums) on metrics, dates, counters, and table columns so numbers align vertically.
- Truncate long strings cleanly with tooltips instead of breaking card heights.

## 3. Tactile Micro-Interactions & States
- Every interactive element (buttons, rows, tabs, cards) MUST have distinct :hover, :focus-visible, and :active (scale-[0.98]) states with smooth easing (duration-150 ease-out).
- Design bespoke skeleton loaders matching the exact geometry of the loaded content—never use generic spinning circles for page loads.
- Craft clean empty states with a clear primary action button and concise helper text.

## 4. Mobile & Desktop Ergonomics
- Enforce an 8px spacing grid (gap-2, gap-4, gap-6, p-6) consistently across all views.
- Adapt complex desktop data tables into clean stacked cards on mobile viewports (<768px) with zero horizontal overflow.
