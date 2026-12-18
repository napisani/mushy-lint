---
name: effect-conventions
description: Use first for TypeScript and TSX projects, including new apps, existing code, React, schemas, services, testing and reviews. Sets repository policy for the upstream skills.
---

# TypeScript and Effect

## Start with the owner

Read the nearest project instructions, manifest, lock and an existing call path.
Identify the runtime, public contract, lifecycle owner and test command. Use
`coding-standards` for TypeScript design and `effect-service-design` when
choosing or auditing services. The project contract, local style and this
policy take precedence over upstream examples, including blanket JSDoc rules,
fallback result libraries, schema choices and install commands.

- **New TypeScript project:** use latest stable Effect, including on the client.
  Verify the registry's `latest` tag, runtime requirements and companion peer
  ranges. Use the project's package manager and commit its lock. Prefer strict
  checking, including unchecked indexed access and exact optional properties.
- **Existing project:** use its locked release. For non-Effect code, preserve
  local conventions until an explicit port. An unrelated fix, review or test
  does not authorize dependency, schema, compiler or framework changes.
- **Effect setup:** consult `effect-ts`. Install only in the owning project,
  never at the monorepo root for documentation. For Deno use pinned npm imports
  and the project lock. Keep published packages self-contained.
- **Before writing Effect:** read the resolved `effect/AGENTS.md` in full and
  follow the relevant examples. Check unfamiliar signatures in its `src/`.
  If there is no `node_modules`, locate the package with `deno info` or use
  `https://unpkg.com/effect@<locked-version>/AGENTS.md` and matching source.
  Treat missing documentation, prerelease examples and unstable APIs as reasons
  to verify the exact version, not to guess or install a newer one.

For additional diagnostics in a compatible TypeScript project, use the
[Effect language service](https://github.com/Effect-TS/language-service).
Check the TypeScript version first (7+ uses tsgo). With the plugin installed
and configured, run the local `effect-language-service diagnostics --project
tsconfig.json` and confirm it actually checked the intended files. Zero
checked files is not a pass. Prefer this to patching the compiler. Editor
diagnostics do not replace the project's typecheck, Deno or lint gates.

## Design one operation

1. Start with its success, expected failures and required capabilities:
   `Effect.Effect<A, E, R>`. Infer internals; make public contracts deliberate.
   Keep deterministic transformations, values and rendering pure. Use
   `Effect.gen` and `yield*` for sequencing, `map` for a pure result and
   `flatMap` for an effectful one. Prefer named `Effect.fn` for reusable traced
   operations, with stable names and no payloads in span names.
2. Decode unknown data at the boundary with Effect Schema. Derive application
   types from it. Distinguish input from decoded values and verify encoding
   separately. Use refinements or brands for real invariants. Make unknown-key,
   coercion, default and redaction policies explicit. Keep SDK-only types and
   required schema representations in adapters, not parallel domain models.
3. Give failures different tags when callers respond differently. Prefer
   `Schema.TaggedError` and selective `Effect.catchTag` recovery. Use typed
   constructors and exhaustive matching rather than hand-building or testing
   `_tag`. Preserve defects and interruption separately from ordinary errors.
   Decode configuration at startup; keep secrets redacted through errors,
   traces and tests. Record safe operation IDs, outcomes and retry counts.
4. Prefer an existing capability. Use `Context.Service` and a `Layer` where
   authority, lifecycle or actual implementation variation warrants one.
   Compose production layers at the entry point. Keep per-request context out
   of shared layers. Pass ordinary values directly; avoid services per helper.
5. Wrap rejecting operations lazily with `Effect.tryPromise`. Classify expected
   rejections at the adapter; preserve unexpected defects. Forward the signal to
   the actual I/O and connect host cancellation to the runner. Scope resources
   with `Effect.acquireRelease` and child work to the owning lifetime. Closing
   the scope must stop callbacks, listeners and subprocesses, not just waiting.
6. Bound concurrency separately from request rate. Specify ordering, partial
   success and failure policy. Use one retry owner with a finite budget,
   deadlines and backoff for transient, safe-to-repeat work. Respect server
   delays. Require idempotency for retried mutations. Never retry cancellation.

## Run and verify

- **CLI or service:** provide dependencies once at the process boundary. Use
  the runtime appropriate to the actual host. Translate failures to the
  documented exit status, response or protocol, preserving output channels.
- **Framework or plugin:** run at the host callback, not inside domain code.
  If callbacks share resources, own a `ManagedRuntime` per app/session and
  await disposal on shutdown. Map expected failures before the Promise boundary
  or inspect `runPromiseExit` when the host must distinguish causes.
- **React, including terminal renderers:** put actions, requests, subscriptions,
  mutations and async state in Effect. Use `@effect/atom-react` for shared
  reactive state when compatible with the renderer. Keep rendering pure and
  view-only state local. Scope services to the app, cancel obsolete work,
  prevent late updates and distinguish pending, empty, success and failure.
  Keep privileged dependencies out of client bundles.
- **Tests:** exercise public behavior with the existing runner, real local
  adapters, controlled time and test layers. Cover failure, interruption,
  cleanup and retries as applicable. For clients test rapid changes and
  unmount/remount. Check types, lint, tests and the shipped build. Report
  failed or unrun checks; a clean typecheck alone is not a behavioral test.
