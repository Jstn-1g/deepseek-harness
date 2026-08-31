# Agent Note: Loader warns when default unwrapping discards plugin metadata

Status: implemented

English | [中文](2026-08-31-loader-default-export-metadata-diagnostic.zh.md)

## Problem

An ESM function plugin can default-export its callback while keeping Cordis metadata as sibling named exports. Loader default-export normalization selects the callback and discards the namespace, so `name`, `Config`, `inject`, `provide`, and `intercept` can disappear without a load-time diagnostic. Missing injection can surface only when a later handler reads the service, far from the malformed module. The [ACP incident](../../../../docs/postmortem/0001-acp-default-export-drops-inject.md) documents the same failure in a first-party plugin, but package rules and source checks do not protect external plugins.

## Decision

Configured entry loads and HMR re-imports pass the module specifier or URL to `Loader.unwrapExports`. At each existing default-unwrapping step, Loader records sibling Cordis metadata, then compares it with the final selected value after normalization. A key is discarded when the final value does not provide it; a sibling `name` is also discarded when it differs from the selected function or class name. Loader emits one warning that names the module, lists the discarded keys, and tells the author to use named plugin exports or attach metadata to the default export.

The diagnostic does not merge properties, reject the plugin, or change ESM/CommonJS selection. Direct `unwrapExports` callers that do not supply a module label retain the previous quiet behavior. Namespace plugins without a default export and class or function defaults that carry their own metadata do not warn.

## Alternatives considered

**Copy sibling metadata onto the default export.** This would make a common ESM form work, but it would invent precedence and mutation semantics when both values define a key or when the default is frozen. A diagnostic fixes the delayed failure without changing plugin identity.

**Reject the module at load time.** A hard error would be clearer but could make previously running third-party plugins unbootable before maintainers decide whether the mixed form is unsupported or should inherit metadata. The warning preserves pre-release compatibility while exposing the correction.

**Rely only on repository export-shape checks.** Static checks protect first-party source but cannot inspect installed external modules. The Loader is the first shared point that observes the imported namespace and selected plugin value.

## Consequences

Malformed mixed-form plugins continue to start under the existing semantics, but configured loads identify the responsible module and the metadata that will not reach Cordis. HMR re-imports apply the same diagnostic to changed modules without warning during HMR's read-only runtime lookup. The real-Loader regression imports a mixed function module plus valid namespace, class, and two-stage interop modules; it observes exactly one warning for `name`, `Config`, and `inject`, proves the callback is not mutated, and observes no warning when a final two-stage default already carries the sibling metadata.
