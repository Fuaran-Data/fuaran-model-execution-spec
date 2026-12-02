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

## Contributing changes

A change to any specified field, ordering, encoding or digest updates **the specification, the
schemas, the emitter and the corpus in the same commit** (§9.5). Run `pwsh ./run.ps1` before
committing; a corpus that lags its emitter certifies nothing.
