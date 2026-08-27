# Agent Note: Keep every settings section reachable inside the modal

Status: implemented

English | [中文](2026-08-27-settings-section-navigation-scroll.zh.md)

## Problem

The settings panel has a viewport-bounded height and clips everything outside its rounded surface. Its content column already gives vertical overflow to the options area, but the navigation column allowed the section list to keep its natural height. When the registered section rows were taller than the space below the navigation title, later rows extended beyond the panel and could neither be seen nor reached with a pointer.

## Decision

The section list in `SettingsRoot.module.css` owns navigation overflow. It fills the space remaining below the title with `flex: 1`, may shrink below its contents with `min-height: 0`, and scrolls vertically with `overflow-y: auto`. The title remains outside that scrollport, while the options area keeps its independent content scrollport. The list inherits the elevated scrollbar token pair from the settings panel.

## Verification

The assembled-browser settings scenario opens the shipping modal at a deterministic 900×260 viewport, where its four real section rows exceed the navigation space. It proves the list has a smaller client height than scroll height, traverses backward from the close button to the final row with the keyboard, verifies that focus scrolls the row fully inside the list, and activates that row with Enter. The same assertion fails on the previous stylesheet because the list keeps its full natural height and never becomes a scrollport.

## Alternatives considered

**Scroll the whole navigation column.** Rejected because the settings title is persistent dialog chrome rather than a section row and should not disappear while the user searches the ledger.

**Let the panel grow with the section ledger.** Rejected because the panel deliberately has one viewport-bounded height across sections; content-sized growth would escape short viewports and reintroduce resizing when the active section changes.

**Give the list a fixed maximum height.** Rejected because the available height already derives from the viewport-bounded panel. A second pixel limit would duplicate that geometry and leave unused space at larger viewports.

## Consequences

Every registered section remains reachable when plugins add rows, browser zoom reduces effective height, or the viewport is short. A scrollbar appears only when the ledger exceeds its available space, and the title and active section content do not move with it. The navigation rail may surrender scrollbar width on platforms with non-overlay bars, but section labels already ellipsize within the rail.
