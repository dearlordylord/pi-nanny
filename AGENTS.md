# Contributor instructions

Purpose: keep research claims and later implementation within the requested scope.
Audience: contributors and coding agents.
Status: active repository guidance.
Authority: maintained workflow guidance; user instructions take precedence.
Expected use: read requirements, research, and CHECKS.md before changes.
Lifecycle: review when the user accepts a design or changes runtime support.

- The user has authorized the small extension implementation and its first connection to the existing existing project pair. Follow docs/implementation-sketch.md; do not silently add durable retry, service management or orchestration.
- Keep one nanny per pi session. Use existing Rex delivery. Do not introduce agent launching, task orchestration, or an independent message broker without a new requirement.
- Distinguish accepted requirements, proposed semantics, source claims, observed runtime behavior, and unverified assumptions.
- Never infer the target pane from inherited REX_BLOCK in a shared agent process. Pass explicit session and block IDs.
- Do not message the user's running agents while probing. Use offline fixtures or explicitly authorized disposable surfaces.
- For TypeScript, use strict types, Effect at I/O boundaries, typed errors, injected clocks, scoped resources, and no unchecked type assertions. No production casts to conceal a boundary mismatch.
- Organize by capability. Do not add generic managers, repositories, package layers, or concurrency machinery until a concrete need appears.
- Follow CHECKS.md. Do not copy Huly-specific SDK, release, native-build, or registry checks into this product.
