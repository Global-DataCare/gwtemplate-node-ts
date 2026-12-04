# AGENTS.md - gwtemplate-node-ts

## Mandatory TDD

Use red-green-refactor TDD for every behavior or flow change. Write and run the smallest executable contract test first; it must fail for the intended reason before implementation begins. Then implement the minimum change and make focused, integration and affected end-to-end tests green. Begin every new or modified test suite with a flow-contract comment. Begin every Playwright or other E2E file with the complete numbered journey and its authorization and persistence invariants. Mocks may isolate units but never replace real boundary proof. Never make a test green by accepting an error, placeholder, pending setup or other incomplete terminal state.

## Purpose
Reference GW backend for asynchronous secure ingestion, indexing, and search across supported resource families.

Primary references:
- `README.md`
- `docs-v1/02-API-AND-ENDPOINTS/02.D-API-CORE-INTEGRATION.md`
- `docs-v1/02-API-AND-ENDPOINTS/02.A-API-ENDPOINTS.md`
- `docs-v1/01-OVERVIEW-AND-GUIDES/01.F-TESTING-PATTERNS.md`
- `docs-v1/06-AUDIT-AND-EVIDENCE/06.A-SEDIA-CAPABILITY-EVIDENCE-MATRIX.md`
- `docs-v1/06-AUDIT-AND-EVIDENCE/06.D-TESTING-GUIDE.md` / `docs-v1/06-AUDIT-AND-EVIDENCE/06.E-END-TO-END-TESTING.md`

All Node/npm gates follow the repository
[`preserve-workspace-node-runtime` skill](.codex/skills/preserve-workspace-node-runtime/SKILL.md),
which is compatible with the Gateway Core Node.js 26.14.0 pin.

## Scope Governance
1. Keep core GW scope explicit and testable.
2. Features outside current core narrative must be documented as extension scope, not mixed into core acceptance criteria.
3. OpenAPI/examples/tests must describe actual behavior, not aspirational behavior.
4. The organization controller publishes products in Pontus-X through the
   external portal/BFF. GW CORE owns the protected data plane and
   must not be documented as reproducing, simulating or directly owning that
   portal publication flow.

## Hard Rules
0. In production each Kubernetes pod/process must unwrap the encrypted service
runtime KEK exactly once through KMS during bootstrap. Inject that process-owned
resource from `buildInfrastructure`; tenant operations use it locally and must
not call KMS. Do not add a singleton/global registry or shared plaintext key.
Google Cloud KMS, AWS KMS and self-hosted HashiCorp Transit are supported
production roots behind the same runtime-KEK boundary. `KEK_SECRET` remains local/demo custody and
must not be represented as the audited production profile.
1. Manager logic is deterministic and claim-driven.
2. Search semantics must be explicit:
- accepted query params
- 0..n result behavior
- OperationOutcome behavior for errors.
3. For DocumentReference indexing/retrieval:
- `DocumentReference.identifier` is logical identifier (UUID/URN)
- `DocumentReference.contenthash` is content hash/CID
- hash-based retrieval must use canonical claim name (`contenthash`), with legacy aliases only if documented.
4. Communication atomic profile constraints must not be presented as native FHIR limitations.
5. Activation controller checks must consume shared policy from `gdc-common-utils-ts` (no duplicated local role parsing).
6. Canonical examples/docs keep these dimensions separate:
- legal-representative and technical occupations use ISCO-08;
- tenant controller authority uses bare `RESPRSN` in
  `ServiceControllerCredential.credentialSubject.owner.additionalType`;
- avoid `|RESPRSN` as canonical output.
7. Every new persistence manager is claims-first:
- `resource.meta.claims` is the canonical business source of truth;
- pass incoming claims through the existing `normalizeContextualizedClaims`
  canonical FHIR-claim validation before `protectConfidentialData`; do not add
  a manager-local or parallel validator;
- persist flat claims as `ConfidentialStorageDoc.content.claims` through
  `protectConfidentialData`, never a version-specific nested FHIR resource;
- build `indexed.attributes` from the governed searchable claim subset and
  protect it with `protectAttributesNameAndValue` before repository storage;
- materialize native FHIR only at an explicit import, projection or export
  adapter boundary; `validateFhirResource` applies to native FHIR at that
  boundary, not to the canonical flat-claims storage representation;
- the mandatory manager test must inspect the exact argument passed to
  `protectConfidentialData`, prove protected attributes, and reject nested FHIR
  fields as persisted business state.
8. GW CORE is a Fabric consumer, not a network-governance executor. A GW image,
deployment or E2E request never authorizes direct production channel, MSP,
policy, lifecycle, package or CCAAS mutation. Such work requires a separately
authorized operator workflow with the exact current signed decision, immutable
pre-change capture, deterministic reviewed plan, reconciler-only apply, audit
record and verified postconditions. If any artifact or authorization is absent,
stop without mutating the network. Product-only lifecycle policy identifies the
governor and never permits bypassing this contract.

## Adapter-independent security

Apply the workspace security contract to Core and all consumers. Enforce
authorization, validation, tenant boundaries, encryption and integrity before
delegating to a queue, storage or communications adapter. Provider-specific
controls add protection. Review the payload crossing the boundary, the normal
entry points, every configured adapter and failure paths. Prove common
behavior with multiple adapter implementations and use real integration
tests to verify each provider's own guarantees. An adapter choice must never
permit a fallback to plaintext or bypass a required check.

## Naming Discipline
1. Keep the common concept first and the specialization last.
2. Prefer names such as:
- `UserProfileIndexStoreInMemory`
- `UserProfileIndexStoreFirestore`
- `UserProfileVaultFirestore`
3. Avoid inverted names such as:
- `InMemoryUserProfileIndexStore`
- `FirestoreUserProfileIndexStore`
4. The reason is programming/autocomplete consistency across backend and SDK runtimes.

## TDD Policy
For any endpoint/manager behavior change:
1. Add failing unit test in manager layer.
2. Add/adjust integration test in route layer.
3. Validate SDK live E2E impact when core flow is affected.
4. For every new persistence manager, add the claims-first storage gate from
   Hard Rule 7 before implementation.

## Quality Gates
- Portal evidence follows `test -> local-network -> test-network -> network`.
  First run unit and integration tests with `networkKind=test`, then prove the
  normal local UI -> BFF -> high-level SDK -> service journey with real
  Playwright, in-memory services and no blockchain. Fixture pages, mocked routes
  and API-only Playwright never replace that cross-system proof. Fabric,
  staging and production follow in that order.
- Before publication, an unpublished SDK may be consumed from an immutable
  `npm pack` tarball as a temporary `--no-save` fail-fast substitution. Restore
  the registry dependency and lockfile immediately afterwards; never commit a
  `file:`, Git, workspace, vendored tarball dependency or its generated lock.
  Publish only after all no-blockchain gates pass, reinstall the exact registry
  version, repeat the reproducible gate, then run `local-network` and staging.
- After a failure, resume at the smallest failed gate. Rerun predecessor gates
  only when they create required state, the fix changes an earlier boundary, or
  environment state is no longer trustworthy. Run the complete suite once at
  branch closure.
- Every affected package or SDK live E2E must run against the real local
  services. A live E2E reported as `SKIP` blocks the release. Finish those live
  E2E gates before `npm publish` or any container image build.
- Type/build scripts as applicable.
- Unit: `npm run test:unit` or targeted jest files.
- Integration: `npm run test:integration` or targeted jest files.
- E2E (when needed): `npm run test:e2e`.
- Swagger/profile sync when changing contract/examples:
  - `npm run build:swagger`

## Core Test Anchors
- `src/__tests__/unit/managers/CommunicationManager.unit.test.ts`
- `src/__tests__/unit/managers/DocumentReferenceManager.test.ts`
- `src/__tests__/integration/composition.bundle-search.api.test.ts`
- `src/__tests__/unit/adapters/activation-trust.adapter.test.ts`

## Live E2E Execution Policy
For real core validation, use orchestration script instead of ad-hoc direct test command:
- `./scripts/run-secure-e2e-google-user.sh`

Collect and preserve audit artifacts:
1. `gw-secure-e2e-*.log`
2. `live-gw-http-trace-*.jsonl`
3. `live-gw-uc5-debug-*.jsonl`

## Release Discipline
- Branch closure is indivisible. One behavior or flow branch owns one patch
  release. Do not open or start another fix/feature branch until the current
  branch has completed red-green TDD, every required no-skip test layer,
  changelog, package and lockfile patch, branch commit and push, explicit merge
  commit, pushed `main`, matching remote refs and a clean worktree.
- Shared-package promotions run from the lowest changed dependency upward:
  publish and verify each immutable package, then pin that exact registry
  version in the next consumer. Never advance a consumer with an unpublished,
  Git, file, workspace or vendored substitute.
- Environment promotion is ordered and cumulative:
  `test -> local-network -> test-network -> network`. A later environment never
  substitutes for an earlier gate, and any affected live E2E reported as
  skipped blocks image build and deployment.
- This repository is a deployable service, not an npm package. Keep
  `package.json#private` set to `true` and preserve the failing
  `prepublishOnly` guard; never run or document `npm publish`. Release
  immutable container images to Artifact Registry and deploy them by digest.
- Update `CHANGELOG.md` under `Unreleased` with explicit endpoint/manager effects.
- Keep docs and API examples synchronized with test-proven behavior.
