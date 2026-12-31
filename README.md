# Model-execution wire specification

A language-neutral, versioned wire specification for **model execution**: how a party that decides
*what to fit* and a party that *runs the fit* exchange work without either seeing inside the other.
Eight shape families, a canonical encoding, one identity rule that joins two independent records of
the same fit, and an executable conformance corpus. Two of the families record what a fitted model
said (an output snapshot) and what a set of criteria concluded about it (a scorecard), carried and
never judged.

```
MODEL_EXECUTION_WIRE.md   the specification. §1–§9 are normative.
schemas/v1/               one JSON Schema per document kind — structural, subordinate to §5.
wire-fixtures/            the conformance corpus. manifest.json is the authoritative enumeration.
run.ps1                   verify the corpus: independent emitter, schema and rule checks, self-tests.
gates/                    the publication-boundary sweep.
LICENSE / NOTICE          Apache-2.0.
```

## Start here

- Implementing? Read §2 (pick a profile), §3 (canonical encoding — this is where the cost is), §4
  (identity), then your profile's families in §5. Appendix A is the checklist, ordered by how often
  each item is the thing that is wrong.
- Certifying? [`wire-fixtures/README.md`](wire-fixtures/README.md).
- Wondering why a shape is the way it is? Appendix B, which is non-normative.

## Verify

```powershell
pwsh ./run.ps1
```

Requires Node.js and PowerShell 7; nothing else, and no build step. The corpus verifies itself three
ways: an independent emitter reproduces every document byte-for-byte, a schema and rule pass checks
what the bytes cannot, and both checkers prove they go red on a mutation. The publication-boundary
gate (`gates/check-publication-boundary.ps1`) sweeps every tracked file for names that do not belong
in a public specification.

## Status

**Version 1.** §1–§9 and Appendix A name no implementation, no product and no language, and carry
no vendor identifiers. They reference two things outside this directory, both published
specifications: the shared conventions the header cites, and the pipeline hash below.

**Two `specHashAlgorithm` values are registered** (§7.4), and the `spec-hash/` fixture family carries
vectors under each:

- **`canonical-json-sha256-v1`**, the minting canonicalisation this specification defines (§4.5), for
  a model specification rendered as JSON.
- **`compute-pipeline-sha256-v1`**, the pipeline hash of the
  [Compute pipeline wire specification](https://github.com/Fuaran-Core/fuaran-pipeline-specification),
  for a model specification that is a Compute pipeline. That specification defines the rule; this one
  registers the identifier and cites it. Its vectors are imported from that specification's corpus
  (`wire-fixtures/import-pipeline.mjs`), never written here.

Nothing is deferred: every shape, encoding rule, registry and refusal class is specified and
certifiable today.

## Changes within version 1

Each of these is additive under §8: `envelopeVersion` stays `1`, and every document emitted before
it keeps its bytes. A reader that predates a change still reads every document; what it does with
the part it does not know is the rule §5 names for it. Newest first.

- **A fit is keyed by the executor's own resolution of its vintage** (§4.3, §9.1.2). Since a `null` row count
  contradicts nothing, a carried `contentRef` and the executor's own can match and still hash differently, and
  §4.3 did not say which enters the composite key: two conformant executors could give one fit two names. It is
  the executor's own, whatever the submission carried. The vector kind `stateful-accept` states an executor's
  state beside a submission, and the key the fit must be registered under. Two vectors of that kind certify the
  rule, one for each side that may not know the count, over a resolution with a `null` row count and the key it
  gives, which are vectors too. No document and no existing key changes; an executor that keys a fit by the ref
  it was handed passed before and fails these, and a harness that does not know the kind reports them as not run.
- **A cursor belongs to the query it was issued for** (§5.5, §7.9, §9.1.1). §5.5 did not say, so one
  executor could page a second query from a cursor and another refuse it, and both conformed. The cursor is
  now refused as `query-cursor-invalid` with any query but its own; `limit` alone may differ between pages.
  A third `stateful-reject` vector for that class carries a cursor issued for another query, and the control
  of all three asks for a page at the `limit` the cursor was issued under and at another. A vector's `state`
  may now list a `registryQuery`, for the query a cursor was issued for. No shape changes; an executor that
  pages any query from a cursor it issued passed before and fails this one.
- **`registry-query/page-units` reports each provider's `rmse` one way.** Both of its outcomes named the
  provider `reference-linear`, one with `rmse` in kilograms and one with no unit. The outcome that states no
  units is now another provider's. Its bytes and its `sha256` in the manifest change; no other vector's do.
- **A content address has the one form the schemas give it** (§4.1, §7.9). §4.1 described the string more
  widely than the schemas did, as any algorithm and any run of lowercase hex; the prose is narrowed to
  the schemas' pattern, `sha256:` and 64 lowercase hex digits, and no schema changed. A reader refuses any
  other form under the member's own class. Five reject classes come with it: `vintage-hash-invalid`,
  `composite-key-spec-hash-invalid`, `outcome-artifact-hash-invalid`, `query-spec-hash-invalid` and
  `score-artifact-key-invalid`. There is a reject vector for every member the schemas type as a content
  address, and the corpus checks that there is. No document the schemas accept is refused; a reader that
  checked the form of some of these members and not others passed before and fails these.
- **An unknown row count matches any** (§5.2, §9.1.1). A carried `contentRef` matches the executor's own
  resolution when the format and the hash are equal and the row counts do not contradict each other: a
  `null` count on either side contradicts nothing, and two stated counts that differ are a mismatch. A
  second `stateful-reject` vector for `vintage-content-ref-mismatch` carries the second case, and its
  control the first. No document changes; an executor that refuses a `null` count beside a known one, or
  that compares the hash alone, passed before and fails this one.
- **A cursor the executor did not issue is refused even where it can be read** (§5.5, §9.1.1). A second
  `stateful-reject` vector for `query-cursor-invalid` carries a cursor that names a registered outcome
  and was never issued. The rule is not new, and no document changes; an executor that pages from any
  cursor it can decode passed the first vector and fails this one.
- **Every refusal decided against executor state has a class and a vector** (§5.7.3, §7.9, §9.1.1). §5.7.3
  says what each refusal class is decided against. Seven reject classes come with it, each with a
  `stateful-reject` vector: `vintage-not-found`, `submission-gate-unit-mismatch`,
  `submission-provider-unknown`, `submission-budget-spent`, `score-artifact-not-found`,
  `score-input-unavailable` and `score-surface-unavailable`. A vector's `state` may now list a
  `fitOutcome` and a `refusal`, for what an executor says it holds in each. No document changes.
- **A quantity and a scorecard row cite the routines behind them** (§5.8, §5.9), as late members: the
  routine's name, version and definition hash, in one shape, `routineRef`. The citation crosses, and the
  routine's validation record does not. Three reject classes come with it: `snapshot-routine-invalid`,
  `scorecard-routine-invalid` and `scorecard-routine-duplicate`.
- **A refusal decided against executor state has a vector** (§7.9, §9.1.1). The vector kind
  `stateful-reject` states what the executor has already answered with beside a conformant request, and
  the refusal it must make. It certifies two refusals §5 already required and no vector asked about:
  `vintage-content-ref-mismatch` and `query-cursor-invalid`. No document changes; a harness that does not
  know the kind reports those vectors as not run.
- **A provider's refusal is its own case** (§5.4, §5.6, §5.7.1). The refusal class
  `providerRefused` (`reason`, a provider-stable identifier a program branches on, and `detail`), the
  lifecycle status `refused`, and the fit outcome's late member `refusal` that carries it. A provider
  that declines work and says why has answered, and the answer is terminal; `provider-failed` and
  status `failed` keep meaning that it did not answer. A reader that predates it reads the class as
  `unspecified` and ignores the outcome's `refusal` member, as §5.7.2 and §8 require. Two reject
  classes come with it: `outcome-refusal-mismatch` and `refusal-provider-refused-malformed`.
- **A scorecard row names the quantity and unit it read** (§5.9), as late members.
- **Two observer families: output snapshots and scorecards** (§5.8, §5.9).
- **A second minting rule, `compute-pipeline-sha256-v1`** (§7.4), with its imported vectors.
- **A diagnostic, a gate and a verdict state their unit** (§3.5, §5.3, §5.4), as late members,
  with the refusal class `gateUnitMismatch`.

## Contributing changes

A change to any specified field, ordering, encoding or digest updates **the specification, the
schemas, the emitter and the corpus in the same commit** (§9.5). Run `pwsh ./run.ps1` before
committing; a corpus that lags its emitter certifies nothing.
