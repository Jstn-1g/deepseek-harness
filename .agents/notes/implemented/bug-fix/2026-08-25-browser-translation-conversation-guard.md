# Agent Note: Browser translation stays outside the conversation body

Status: implemented

English | [中文](2026-08-25-browser-translation-conversation-guard.zh.md)

## Problem

Chrome's built-in page translator rewrites rendered text nodes beneath application code. In [Discussion #3658](https://github.com/deepseek-ai/deepseek-harness/discussions/3658), translation inside the live conversation can make composer text invisible and replace nodes that React later tries to remove, ending reconciliation with a `NotFoundError`.

The resident `ConversationRoot` owns one scroll body containing the session message view and composer. Its sibling session header sits outside that body. Individual message and composer renderers are extensible slot contributions, so they do not form a stable exhaustive list of translation targets.

## Decision

`ConversationRoot` puts both `translate="no"` and the literal `notranslate` class on `[data-conversation-scroll]`. The inherited HTML attribute and the translator-recognized class keep the resident message and composer subtree out of page translation, including slot-contributed descendants. The session header and the surrounding application shell remain outside the opt-out.

The markup is unconditional. The client does not identify a browser, observe translator mutations, or repair DOM nodes after an external rewrite.

## Verification

The skeleton component test asserts that the scroll-body owner carries both markers, contains the assembled message view and textarea, and leaves the outer conversation root unmarked. The full GUI suite exercises the same assembled client composition, and the production build confirms that the markup ships in the Web bundle.

## Alternatives considered

**Mark the document or application root.** Rejected because it would also prevent translation of navigation, settings, and other UI outside the reported failure domain.

**Mark only the built-in message and input components.** Rejected because message views, composer takeovers, and their descendants can arrive through slots. The stable shared owner protects those contributions without duplicating browser policy across renderers.

**Detect Chrome or translator mutations.** Rejected because browser identity does not prove that translation is active, while mutation observation reacts only after an external actor has changed React-owned DOM.

**Use only one opt-out marker.** Rejected because `translate="no"` states the standard HTML intent while `notranslate` names the convention used by the affected translator. Keeping both on one owner is local and declarative.

## Consequences

Page translation leaves conversation messages and composer UI unchanged, trading in-place translation of that content for stable React-owned DOM. Other application regions remain eligible for translation. A contribution rendered through a portal outside `[data-conversation-scroll]` is not protected and must make its own ownership decision. jsdom coverage pins the DOM contract but does not execute Chrome's translator, so the original Chrome reproduction remains the engine-level evidence.
