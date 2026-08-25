# Agent Note: Prevent touch tooltip ghosts without muting keyboard focus

Status: implemented

English | [中文](2026-08-25-touch-tooltip-input-modality.zh.md)

## Problem

On touch WebKit, tapping a tooltip-wrapped sidebar control can produce a touch pointer event followed by compatibility mouse and focus events. The shared `Tooltip` listened to mouse entry and every focus, so that synthetic sequence could mount a bubble even though no hover exit would follow. The result was a tooltip stranded over the interface after the control had already activated, as reported in [Discussion #4520](https://github.com/deepseek-ai/deepseek-harness/discussions/4520).

Keyboard users still need focus-triggered labels. The fix therefore has to distinguish the reason for focus rather than suppressing focus behavior on devices that happen to support touch.

## Decision

`Tooltip` chains the anchor's `pointerenter` and `pointerleave` handlers and owns hover state only for non-touch pointers. Touch pointer entry cancels a delayed show, clears the hover/focus triggers, and dismisses a visible bubble. Because Tooltip no longer listens to `mouseenter`, the compatibility mouse-entry event synthesized after a touch has no tooltip path.

Focus opens the bubble only when the anchor matches `:focus-visible`. This preserves immediate keyboard discovery and leaves pointer-caused focus silent. The child's pointer, focus, and blur handlers continue to run first, the anchor still receives no wrapper, pen hover remains supported, and non-touch pointer leave retains the existing immediate-hide behavior.

This change addresses the stranded-tooltip portion of #4520 only. Touch-target sizing overlaps the public report and work tracked in Discussion #4438, and a broad `touch-action` policy affects controls beyond Tooltip; neither is bundled into this primitive-level fix.

## Alternatives considered

**Use a coarse-pointer media query.** Rejected because hybrid devices can have both touch and mouse input. The current event's `pointerType` is the relevant evidence.

**Suppress all focus-triggered tooltips on touch-capable devices.** Rejected because a keyboard attached to the same device still needs focus labels.

**Keep mouse handlers and remember that a touch just occurred.** Rejected because a timeout-based suppression flag introduces ordering and expiry state that pointer events already encode directly.

**Bundle target-size and double-tap policy changes.** Rejected because those have different owners and accessibility tradeoffs, and #4438 already tracks overlapping public report and implementation work.

## Verification

The Tooltip client suite replays the failure sequence—touch pointer entry, compatibility mouse entry, pointer-caused focus, and click—and verifies that no bubble appears after the hover delay. It then verifies immediate keyboard-visible focus on the same anchor. A hybrid-input regression opens a keyboard bubble, switches to touch, and verifies immediate dismissal; it also proves that touch cancels a pending mouse-hover timer. Existing coverage was migrated to pointer events and continues to cover delayed mouse hover, pen hover, leave cancellation, placement, child-handler chaining, disabled state, ref forwarding, and hover/focus trigger interaction. The assembled queue-actions browser scenario also verifies that pointer-driven control replacement no longer leaves Save/Edit tooltips in the stable accessibility tree.

## Consequences

Touch taps no longer strand tooltip bubbles, while mouse and pen hover and keyboard-visible focus keep their existing behavior. Programmatic or pointer-caused focus that does not match `:focus-visible` no longer opens a tooltip. Consumers that relied on Tooltip injecting mouse-entry handlers must use pointer handlers; the child's own mouse handlers remain untouched.
