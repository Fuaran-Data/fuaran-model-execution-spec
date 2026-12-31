// SPDX-License-Identifier: Apache-2.0
//
// A deliberately minimal emitter for the model-execution conformance
// corpus — written against MODEL_EXECUTION_WIRE.md alone, with zero
// dependencies beyond Node's own crypto and fs.
//
// Its job is triangulation, not coverage. One emitter cannot tell its own
// accidents from the protocol: whatever it does becomes "the format"
// simply because it is the only thing producing bytes. So this script
// takes reference VALUES in unsorted, unstamped authoring order, applies
// the ordering, encoding and identity rules as the specification states
// them, and compares its output byte-for-byte against the committed
// fixtures. A divergence is a specification bug by definition — either
// the spec failed to state a rule, or it stated one that is not being
// followed.
//
//   node emit.mjs              # check against the committed corpus
//   node emit.mjs --write      # rewrite the documents and the index fields derived from them
//   node emit.mjs --self-test  # prove a mutated document makes this go red
//
// Reject and accept vectors are NOT emitted (§9.6): a reject vector is a
// document an implementation must refuse, so reproducing its bytes proves
// nothing, and an accept vector is deliberately not something a
// conformant emitter would produce. A stateful vector's request IS emitted:
// it is a conformant document, and only what the executor it is put to
// already holds decides the answer (§9.1.1, §9.1.2). Its index entry is
// emitted with it.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// ── canonical encoding (§3) ──────────────────────────────────────────

/** A RECORD: member order is the shape's declaration order (§3.1 r3). */
const rec = (pairs) => "{" + pairs.map(([k, v]) => JSON.stringify(k) + ":" + v).join(",") + "}";

/** A MAP: member order is ordinal ascending by key (§3.1 r4). */
const map = (entries, encode) =>
  "{" +
  Object.keys(entries)
    .sort(ordinal)
    .map((k) => JSON.stringify(k) + ":" + encode(entries[k]))
    .join(",") +
  "}";

const arr = (items) => "[" + items.join(",") + "]";
const str = (value) => JSON.stringify(value);
const bool = (value) => (value ? "true" : "false");

/** 32-bit integer: a JSON number (§3.1 r7). */
const i32 = (value) => {
  if (!Number.isInteger(value)) throw new Error(`not an int32: ${value}`);
  return String(value);
};

/** 64-bit integer: a sign-prefixed decimal STRING (§3.1 r8). */
const i64 = (value) => {
  const n = BigInt(value);
  return JSON.stringify((n < 0n ? "-" : "+") + (n < 0n ? -n : n).toString());
};

/** Real: a JSON number, shortest round-trip decimal (§3.1 r9). */
const real = (value) => {
  if (!Number.isFinite(value)) throw new Error(`non-finite value on the wire: ${value}`);
  return String(value);
};

/** Instant: ISO-8601 with an explicit offset (§3.1 r11). */
const instant = (value) => JSON.stringify(value);

/** Optional: absent is `null`, present is the value (§3.1 r5). */
const opt = (value, encode) => (value === null || value === undefined ? "null" : encode(value));

/** A late member (§3.1 rule 5): a member added after version 1 is OMITTED
 *  when it carries nothing — never `null`, never `{}` — so a document that
 *  states nothing in it keeps the bytes it had before the member existed. */
const late = (name, value, encode) => (value === null || value === undefined ? [] : [[name, encode(value)]]);

/** Ordinal (code-unit) comparison — never culture-sensitive (§3.1 r12). */
const ordinal = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const by = (key) => (a, b) => ordinal(key(a), key(b));

const sha256Hex = (text) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

/** A content address: `{algorithm}:{lowercase hex}` (§4.1). */
const address = (bytes) => "sha256:" + sha256Hex(bytes);

// ── the minting canonicalisation (§4.5) ──────────────────────────────
//
// `canonical-json-sha256-v1`. Deliberately NOT §3's record rule: a
// specification's interior has no published field order, so EVERY object
// sorts — the §3.1 rule 4 map rule applied recursively — and there is no
// 64-bit-integer form inside a payload. Arrays keep their order, because
// an array's order is data.
//
// The canonical form is an intermediate: it is hashed and discarded. The
// payload on the wire is whatever the submitter rendered (§3.1 r13),
// which is why two payloads that differ only in member order mint one
// hash.

const SPEC_HASH_ALGORITHM = "canonical-json-sha256-v1";
const MAX_NESTING_DEPTH = 64;

const canonicalValue = (value, depth = 0) => {
  if (depth > MAX_NESTING_DEPTH)
    throw new Error(`nesting depth exceeds maximum of ${MAX_NESTING_DEPTH} (§3.1 rule 14, §4.5)`);
  if (value === null) return "null";
  if (typeof value === "boolean") return bool(value);
  if (typeof value === "string") return str(value);
  if (typeof value === "number") {
    // Outside the rule's domain (§4.5): a value that does not survive a
    // round trip through binary64 would collide two specifications onto
    // one identity. Render it as a string instead.
    if (!Number.isFinite(value)) throw new Error(`non-finite number in a rendered specification: ${value}`);
    if (Number.isInteger(value) && !Number.isSafeInteger(value))
      throw new Error(`${value} is not exactly representable as an IEEE-754 double — render it as a string (§4.5)`);
    return real(value);
  }
  if (Array.isArray(value)) return arr(value.map((item) => canonicalValue(item, depth + 1)));
  return map(value, (v) => canonicalValue(v, depth + 1));
};

/** §4.5 step 2 — the bytes that get hashed, never transmitted. */
const canonicalSpecPayload = (rendered) => canonicalValue(JSON.parse(rendered));

/** §4.5 step 3 — the value a submitter puts in `specHash`. */
const mintSpecHash = (rendered) => address(canonicalSpecPayload(rendered));

// ── the pipeline hash (§7.4, §9.4) ───────────────────────────────────
//
// `compute-pipeline-sha256-v1` is NOT this specification's rule: the
// Compute pipeline wire specification defines it (its §7.1) and its
// corpus certifies it. The vectors here are that corpus's canonical
// pipeline documents, imported by `import-pipeline.mjs` and never
// authored in this repository, so the payload of each IS the canonical
// document and the rule over it is one step: digest the bytes.
//
// That is all this emitter does with a pipeline. It does not encode one,
// and a payload that is a pipeline in some other member order is that
// specification's subject, not this corpus's.

const PIPELINE_HASH_ALGORITHM = "compute-pipeline-sha256-v1";

const pipelineImport = JSON.parse(readFileSync(join(here, "pipeline-vectors.json"), "utf8"));
if (pipelineImport.source.hashAlgorithm !== PIPELINE_HASH_ALGORITHM)
  throw new Error(`pipeline-vectors.json was imported under '${pipelineImport.source.hashAlgorithm}', not '${PIPELINE_HASH_ALGORITHM}'`);

/** The pipeline hash of a payload that is already the canonical document. */
const mintPipelineHash = (canonicalDocument) => address(canonicalDocument);

// ── shapes (§5) ──────────────────────────────────────────────────────

/** A member the schema types as a content address (§4.1). An address made
 *  elsewhere is carried here, so its form is asked about where it is written. */
const contentAddress = (member) => (hash) => {
  if (!/^sha256:[0-9a-f]{64}$/.test(hash)) throw new Error(`${member} '${hash}' is not a content address (§4.1)`);
  return str(hash);
};

const contentRef = (c) =>
  rec([
    ["format", str(c.format)],
    ["hash", contentAddress("hash")(c.hash)],
    ["rowCount", opt(c.rowCount, i64)],
  ]);

const vintageRef = (v) =>
  rec([
    ["datasetId", str(v.datasetId)],
    ["version", i32(v.version)],
    ["contentRef", opt(v.contentRef, contentRef)],
  ]);

const resolvedVintage = (r) =>
  rec([
    ["ref", vintageRef(r.ref)],
    ["createdAt", instant(r.createdAt)],
    ["isLatest", bool(r.isLatest)],
  ]);

const gate = (g) =>
  rec([
    ["name", str(g.name)],
    ["threshold", real(g.threshold)],
    // The unit the threshold is stated in (§5.3), a late member.
    ...late("unit", g.unit, str),
    ["direction", str(g.direction)],
  ]);

const fitSubmission = (s) =>
  rec([
    ["vintage", vintageRef(s.vintage)],
    // Opaque: the bytes the submitter handed over, neither parsed nor
    // re-encoded (§3.1 r13).
    ["specPayload", str(s.specPayload)],
    ["specHash", contentAddress("specHash")(s.specHash)],
    ["specHashAlgorithm", str(s.specHashAlgorithm)],
    ["providerKind", str(s.providerKind)],
    ["seed", i64(s.seed)],
    ["gates", arr([...s.gates].sort(by((g) => g.name)).map(gate))],
    ["submitterClass", str(s.submitterClass)],
  ]);

/** The one list that is NOT sorted: the receipt indexes into it (§5.3). */
const fitSubmissionBatch = (b) =>
  rec([
    ["batchId", str(b.batchId)],
    ["submissions", arr(b.submissions.map(fitSubmission))],
  ]);

const acceptedItem = (a) =>
  rec([
    ["index", i32(a.index)],
    ["jobId", str(a.jobId)],
  ]);

const rejectedItem = (r) =>
  rec([
    ["index", i32(r.index)],
    ["reason", refusal(r.reason)],
  ]);

const submissionReceipt = (r) =>
  rec([
    ["batchId", str(r.batchId)],
    ["itemCount", i32(r.itemCount)],
    ["accepted", arr([...r.accepted].sort((a, b) => a.index - b.index).map(acceptedItem))],
    ["rejected", arr([...r.rejected].sort((a, b) => a.index - b.index).map(rejectedItem))],
  ]);

const artifactRef = (a) =>
  rec([
    ["artifactId", str(a.artifactId)],
    ["contentHash", contentAddress("contentHash")(a.contentHash)],
    ["format", opt(a.format, str)],
  ]);

const gateVerdict = (v) =>
  rec([
    ["name", str(v.name)],
    ["threshold", real(v.threshold)],
    ...late("unit", v.unit, str),
    ["direction", str(v.direction)],
    ["observed", real(v.observed)],
    ["passed", bool(v.passed)],
  ]);

/** The join (§4.3). Its canonical bytes ARE the fit's identity. */
const compositeKey = (k) =>
  rec([
    ["specHash", contentAddress("specHash")(k.specHash)],
    ["vintage", vintageRef(k.vintage)],
    ["seed", i64(k.seed)],
    ["providerId", str(k.providerId)],
    ["providerVersion", str(k.providerVersion)],
  ]);

const compositeKeyHash = (k) => address(compositeKey(k));

const timing = (t) =>
  rec([
    ["submittedAt", instant(t.submittedAt)],
    ["startedAt", opt(t.startedAt, instant)],
    ["completedAt", opt(t.completedAt, instant)],
    ["durationMs", opt(t.durationMs, i64)],
  ]);

const cost = (c) =>
  rec([
    ["unit", str(c.unit)],
    ["amount", real(c.amount)],
  ]);

const fitOutcome = (o) =>
  rec([
    // Never carried by the author: derived here, so a hand-authored
    // fixture cannot disagree with its own identity.
    ["compositeKeyHash", str(compositeKeyHash(o.compositeKey))],
    ["compositeKey", compositeKey(o.compositeKey)],
    ["artifactRef", opt(o.artifactRef, artifactRef)],
    // A non-finite diagnostic is omitted, never encoded (§5.4).
    ["diagnostics", map(finiteOnly(o.diagnostics), real)],
    // A late member: omitted when empty, and a unit goes with its
    // diagnostic when that diagnostic is omitted (§5.4).
    ...late("diagnosticUnits", unitsOf(o), (units) => map(units, str)),
    ["gateVerdicts", arr([...o.gateVerdicts].sort(by((v) => v.name)).map(gateVerdict))],
    ["status", str(o.status)],
    // A late member, carried when and only when the provider refused (§5.4).
    ...late("refusal", refusalOf(o), refusal),
    ["timing", timing(o.timing)],
    ["cost", opt(o.cost, cost)],
    ["annotations", map(o.annotations, str)],
    ["registeredAt", instant(o.registeredAt)],
  ]);

/** The outcome's refusal, refused unless it and the `refused` status come
 *  together (§5.4): one without the other is a refusal nobody can read, or
 *  an answer recorded against the wrong status. */
const refusalOf = (o) => {
  const refused = o.status === "refused";
  const carried = o.refusal !== null && o.refusal !== undefined;
  if (refused !== carried)
    throw new Error(refused ? "a refused outcome carries no refusal" : `a '${o.status}' outcome carries a refusal`);
  if (carried && o.refusal.class !== "providerRefused")
    throw new Error(`a refused outcome's refusal must have class 'providerRefused', got '${o.refusal.class}' (§5.4)`);
  return carried ? o.refusal : null;
};

const finiteOnly = (entries) =>
  Object.fromEntries(Object.entries(entries).filter(([, v]) => Number.isFinite(v)));

/** The units of the diagnostics the outcome actually carries, or null when
 *  that leaves none. */
const unitsOf = (o) => {
  const kept = finiteOnly(o.diagnostics);
  const units = Object.entries(o.diagnosticUnits ?? {}).filter(([name]) => name in kept);
  return units.length === 0 ? null : Object.fromEntries(units);
};

const page = (p) =>
  rec([
    ["cursor", opt(p.cursor, str)],
    ["limit", i32(p.limit)],
  ]);

const registryQuery = (q) =>
  rec([
    ["specHashes", arr([...q.specHashes].sort(ordinal).map(contentAddress("specHashes")))],
    [
      "vintages",
      arr(
        [...q.vintages]
          .sort((a, b) => ordinal(a.datasetId, b.datasetId) || a.version - b.version)
          .map(vintageRef),
      ),
    ],
    ["statuses", arr([...q.statuses].sort(ordinal).map(str))],
    ["batchId", opt(q.batchId, str)],
    ["page", page(q.page)],
  ]);

const outcomePage = (p) =>
  rec([
    [
      "outcomes",
      arr([...p.outcomes].sort(by((o) => compositeKeyHash(o.compositeKey))).map(fitOutcome)),
    ],
    ["nextCursor", opt(p.nextCursor, str)],
  ]);

const scoreRequest = (s) =>
  rec([
    ["artifactKeyHash", contentAddress("artifactKeyHash")(s.artifactKeyHash)],
    ["input", vintageRef(s.input)],
    ["outputDatasetId", str(s.outputDatasetId)],
  ]);

// ── output snapshots and scorecards (§5.8, §5.9) ─────────────────────
//
// Three tagged shapes (§3.4), each discriminated by `kind`, and each
// vocabulary closed (§7.10): an unregistered case is a defect here, never
// an encoding.

const quantityValueMembers = {
  scalar: (v) => [["value", real(v.value)]],
  interval: (v) => {
    if (v.low > v.high) throw new Error(`an interval's low ${v.low} is above its high ${v.high} (§5.8)`);
    return [
      ["low", real(v.low)],
      ["high", real(v.high)],
    ];
  },
  distribution: (v) => {
    if (Object.keys(v.buckets).length === 0) throw new Error("a distribution carries at least one bucket (§5.8)");
    return [["buckets", map(v.buckets, real)]];
  },
  categorical: (v) => [["label", str(v.label)]],
};

const tagged = (vocabulary, what) => (v) => {
  const members = vocabulary[v.kind];
  if (!members) throw new Error(`${what} '${v.kind}' is not in the closed vocabulary (§7.10)`);
  return rec([["kind", str(v.kind)], ...members(v)]);
};

const quantityValue = tagged(quantityValueMembers, "quantity value kind");

const force = tagged(
  {
    hard: () => [],
    soft: (f) => [["weight", real(f.weight)]],
    report: () => [],
  },
  "force",
);

const verdict = tagged(
  {
    pass: () => [],
    fail: () => [],
    unevaluated: (v) => [["reason", str(v.reason)]],
  },
  "verdict",
);

const STRENGTHS = ["firm", "typical", "weak"];
const strength = (s) => {
  if (!STRENGTHS.includes(s)) throw new Error(`strength '${s}' is not in the closed vocabulary (§7.10)`);
  return str(s);
};

/** A citation of the routine behind a value (§5.8): one shape, on a quantity
 *  and on a score row. The definition does not cross, so its address is
 *  carried and never recomputed. */
const routineRef = (r) => {
  if (!r.name || !r.version) throw new Error("a cited routine has a name and a version (§5.8)");
  return rec([
    ["name", str(r.name)],
    ["version", str(r.version)],
    ["definitionHash", contentAddress("definitionHash")(r.definitionHash)],
  ]);
};

/** Sorted by name, then version; one entry for each pair (§5.9). */
const routineRefs = (routines) => {
  const sorted = [...routines].sort((a, b) => ordinal(a.name, b.name) || ordinal(a.version, b.version));
  sorted.forEach((r, i) => {
    if (i > 0 && r.name === sorted[i - 1].name && r.version === sorted[i - 1].version)
      throw new Error(`a row cites routine '${r.name}' version '${r.version}' twice (§5.9)`);
  });
  return arr(sorted.map(routineRef));
};

/** `scope`, `unit` and `routine` are late members (§3.1 rule 5): the whole
 *  model, no unit and no routine are omissions, never `null` and never the
 *  empty string. */
const quantity = (q) =>
  rec([
    ["name", str(q.name)],
    ...late("scope", q.scope || null, str),
    ...late("unit", q.unit, str),
    ["value", quantityValue(q.value)],
    ...late("routine", q.routine, routineRef),
  ]);

/** Sorted by name, then scope; the whole model (no scope) sorts first. */
const byNameThenScope = (a, b) => ordinal(a.name, b.name) || ordinal(a.scope ?? "", b.scope ?? "");

const outputSnapshot = (s) =>
  rec([
    // Derived, never authored, exactly as a fit outcome's is (§4.3).
    ["compositeKeyHash", str(compositeKeyHash(s.compositeKey))],
    ["compositeKey", compositeKey(s.compositeKey)],
    ["quantities", arr([...s.quantities].sort(byNameThenScope).map(quantity))],
    ["recordedAt", instant(s.recordedAt)],
  ]);

/** The quantity a row read, by its address in the snapshot and its unit
 *  (§5.9). A record added after version 1, so `scope` and `unit` are late
 *  from its first day, exactly as on a quantity. */
const quantityRef = (q) =>
  rec([
    ["name", str(q.name)],
    ...late("scope", q.scope || null, str),
    ...late("unit", q.unit, str),
  ]);

/** A row not evaluated carries no margin: a margin is the distance a
 *  comparison measured, and none was made (§5.9). */
const scoreRow = (r) => {
  if (r.verdict.kind === "unevaluated" && r.margin !== undefined && r.margin !== null)
    throw new Error(`row '${r.criterionId}' was not evaluated and cannot carry a margin (§5.9)`);
  return rec([
    ["criterionId", str(r.criterionId)],
    ["force", force(r.force)],
    ["source", str(r.source)],
    ["strength", strength(r.strength)],
    ["verdict", verdict(r.verdict)],
    ...late("value", r.value, quantityValue),
    ...late("margin", r.margin, real),
    ...late("quantity", r.quantity, quantityRef),
    ...late("routines", r.routines?.length ? r.routines : null, routineRefs),
  ]);
};

const scorecard = (c) =>
  rec([
    ["compositeKeyHash", str(compositeKeyHash(c.compositeKey))],
    ["compositeKey", compositeKey(c.compositeKey)],
    ["criteriaHash", str(c.criteriaHash)],
    ["rows", arr([...c.rows].sort(by((r) => r.criterionId)).map(scoreRow))],
    ["recordedAt", instant(c.recordedAt)],
  ]);

// ── refusals (§5.7) ──────────────────────────────────────────────────
//
// A tagged record: `class` first, then that case's declared members in
// declaration order (§3.4). There is no nested single-member-object form.

const refusalMembers = {
  envelopeVersionMismatch: (r) => [
    ["received", i32(r.received)],
    ["accepted", arr([...r.accepted].sort((a, b) => a - b).map(i32))],
  ],
  unknownDocumentKind: (r) => [
    ["kind", str(r.kind)],
    ["known", arr([...r.known].sort(ordinal).map(str))],
  ],
  invalidSubmission: (r) => [["reason", str(r.reason)]],
  invalidQuery: (r) => [["reason", str(r.reason)]],
  unknownProvider: (r) => [
    ["kind", str(r.kind)],
    ["known", arr([...r.known].sort(ordinal).map(str))],
  ],
  budgetDenied: (r) => [
    ["quota", real(r.quota)],
    ["spent", real(r.spent)],
    ["unit", str(r.unit)],
  ],
  gateFailed: (r) => [["verdicts", arr([...r.verdicts].sort(by((v) => v.name)).map(gateVerdict))]],
  policyRefused: (r) => [["rule", str(r.rule)]],
  scopeUnavailable: () => [],
  forbidden: (r) => [["reason", str(r.reason)]],
  notFound: (r) => [
    ["what", str(r.what)],
    ["id", str(r.id)],
  ],
  substrateUnavailable: (r) => [["surface", str(r.surface)]],
  scoreRefused: (r) => [
    ["reason", str(r.reason)],
    ["detail", str(r.detail)],
  ],
  storageFailure: (r) => [["reason", str(r.reason)]],
  unspecified: (r) => [["message", str(r.message)]],
  // Registered after version 1, so its members are declared from its first
  // day: all present, `null` where a side states no unit (§5.7.1).
  gateUnitMismatch: (r) => [
    ["name", str(r.name)],
    ["unit", opt(r.unit, str)],
    ["reported", opt(r.reported, str)],
  ],
  // Registered after version 1, members declared from its first day. The
  // reason is the provider's own stable identifier, under the §7 lexical
  // rule — the member a program branches on, so it is never free text.
  providerRefused: (r) => {
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(r.reason ?? ""))
      throw new Error(`providerRefused reason '${r.reason}' breaks the §7 lexical rule`);
    return [
      ["reason", str(r.reason)],
      ["detail", str(r.detail)],
    ];
  },
};

function refusal(r) {
  const members = refusalMembers[r.class];
  if (!members) throw new Error(`refusal class '${r.class}' is not in the closed vocabulary (§5.7.1)`);
  return rec([["class", str(r.class)], ...members(r)]);
}

// ── the envelope (§5.1) ──────────────────────────────────────────────

const bodies = {
  vintageRef,
  resolvedVintage,
  fitSubmission,
  fitSubmissionBatch,
  submissionReceipt,
  compositeKey,
  fitOutcome,
  registryQuery,
  outcomePage,
  scoreRequest,
  refusal,
  outputSnapshot,
  scorecard,
};

const envelope = (kind, body) => {
  const encode = bodies[kind];
  if (!encode) throw new Error(`kind '${kind}' is not registered (§7.1)`);
  return rec([
    ["envelopeVersion", i32(1)],
    ["kind", str(kind)],
    ["body", encode(body)],
  ]);
};

// ── reference values ─────────────────────────────────────────────────
//
// Authored deliberately OUT of canonical order — unsorted gates, unsorted
// diagnostics, unsorted query filters — so the emitter, not the author,
// is responsible for the ordering the specification requires.

const panelRef = {
  datasetId: "quarterly-panel",
  version: 7,
  contentRef: {
    format: "parquet",
    hash: "sha256:9f2c8b1e4d6a0357c19e8b4f2a6d5c3018e7b9a4f1c6d2e830b5a7c94f1d6e28",
    rowCount: 148_920,
  },
};

/** The same bytes, to a holder that does not know how many rows they are. */
const panelRefRowsUnknown = { ...panelRef, contentRef: { ...panelRef.contentRef, rowCount: null } };

/** The ordinary submitter shape: pinned by (datasetId, version) alone. */
const panelPin = { datasetId: "quarterly-panel", version: 7, contentRef: null };

const holdoutPin = { datasetId: "quarterly-holdout", version: 2, contentRef: null };

// The rendered specification crosses opaque (§3.1 r13). Its interior
// happens to be JSON here, which is what puts it inside §4.5's domain;
// nothing in the protocol knows or cares what the members mean. Note the
// members are NOT in sorted order: the rendering is whatever the
// submitter produced, and canonicalisation happens only for minting.
const specPayload =
  '{"family":"linear","response":"units","terms":["price","promotion","seasonality"],"prior":{"scale":2.5}}';

const altSpecPayload =
  '{"family":"linear","response":"units","terms":["price","promotion"],"prior":{"scale":1}}';

// Minted here rather than quoted (§4.5), so no fixture can carry a hash
// that disagrees with its own payload. Before the minting rule was
// specified these were constants, and a constant is exactly what a
// fixture family for a hashing rule cannot be built out of.
const specHash = mintSpecHash(specPayload);
const altSpecHash = mintSpecHash(altSpecPayload);

const specHashAlgorithm = SPEC_HASH_ALGORITHM;

const submission = {
  vintage: panelPin,
  specPayload,
  specHash,
  specHashAlgorithm,
  providerKind: "reference-linear",
  seed: 20260720,
  // Out of order on purpose.
  gates: [
    { name: "rmse", threshold: 0.25, direction: "atMost" },
    { name: "coverage", threshold: 0.9, direction: "atLeast" },
    { name: "r-squared", threshold: 0.72, direction: "atLeast" },
  ],
  submitterClass: "human",
};

const agentSubmission = {
  ...submission,
  vintage: holdoutPin,
  specPayload: altSpecPayload,
  specHash: altSpecHash,
  seed: -1,
  gates: [],
  submitterClass: "agent",
};

const scheduledSubmission = {
  ...submission,
  seed: 9007199254740993n, // beyond exact double range — the reason for §3.2 divergence 2
  submitterClass: "scheduled",
};

const batch = {
  batchId: "batch-2026-07-20-a",
  submissions: [submission, agentSubmission, scheduledSubmission],
};

const receipt = {
  batchId: batch.batchId,
  itemCount: 3,
  accepted: [
    { index: 2, jobId: "job-8c41" },
    { index: 0, jobId: "job-3a17" },
  ],
  rejected: [
    {
      index: 1,
      reason: { class: "unknownProvider", kind: "reference-linear", known: ["reference-null", "reference-mean"] },
    },
  ],
};

const primaryKey = {
  specHash,
  vintage: panelRef,
  seed: 20260720,
  providerId: "reference-linear",
  providerVersion: "1.4.0",
};

const secondaryKey = { ...primaryKey, specHash: altSpecHash, seed: -1 };

/** The key of the same work at an executor that does not know the row count:
 *  its own resolution is what enters a key (§4.3). */
const rowsUnknownKey = { ...primaryKey, vintage: panelRefRowsUnknown };

const outcome = {
  compositeKey: primaryKey,
  artifactRef: {
    artifactId: "artifact-4f19",
    contentHash: "sha256:2c624232cdd221771294dfbb310aca000a0df6ac8b66b696d90ef06fdefb64a3",
    format: "arrow-ipc",
  },
  // Out of order on purpose; the Infinity entry is dropped, not encoded.
  diagnostics: {
    rmse: 0.2137,
    "r-squared": 0.8413,
    coverage: 0.94,
    "log-likelihood": -1284.5,
    "condition-number": Number.POSITIVE_INFINITY,
  },
  gateVerdicts: [
    { name: "rmse", threshold: 0.25, direction: "atMost", observed: 0.2137, passed: true },
    { name: "coverage", threshold: 0.9, direction: "atLeast", observed: 0.94, passed: true },
    { name: "r-squared", threshold: 0.72, direction: "atLeast", observed: 0.8413, passed: true },
  ],
  status: "approved",
  timing: {
    submittedAt: "2026-07-20T09:30:00+00:00",
    startedAt: "2026-07-20T09:30:04+00:00",
    completedAt: "2026-07-20T09:47:11+00:00",
    durationMs: 1027000,
  },
  cost: { unit: "core-seconds", amount: 1027.5 },
  annotations: { reviewer: "unassigned", "run-note": "baseline refit on the new vintage" },
  registeredAt: "2026-07-20T09:47:12+00:00",
};

const gateFailedOutcome = {
  compositeKey: secondaryKey,
  artifactRef: null,
  diagnostics: { rmse: 0.4402, coverage: 0.61 },
  gateVerdicts: [
    { name: "coverage", threshold: 0.9, direction: "atLeast", observed: 0.61, passed: false },
    { name: "rmse", threshold: 0.25, direction: "atMost", observed: 0.4402, passed: false },
  ],
  status: "failed",
  timing: {
    submittedAt: "2026-07-20T09:30:00+00:00",
    startedAt: "2026-07-20T09:30:05+00:00",
    completedAt: "2026-07-20T09:38:40+00:00",
    durationMs: 515000,
  },
  cost: null,
  annotations: {},
  registeredAt: "2026-07-20T09:38:41+00:00",
};

// A backend that states what its diagnostics measure (§3.5, §5.4): an error
// in kilograms, a ratio that is dimensionless, a mean absolute error in
// pence, and one diagnostic it states no unit for. The Infinity entry is
// dropped, and its unit with it. Gates state the unit of their threshold,
// and the gate on the unit-less diagnostic states none.
const unitsKey = { ...primaryKey, seed: 20261013 };

const unitsOutcome = {
  compositeKey: unitsKey,
  artifactRef: {
    artifactId: "artifact-7c02",
    contentHash: "sha256:5e8a1f0c7d93b46e2a1c0f8b7d6e5a4938271605f4e3d2c1b0a9f8e7d6c5b4a3",
    format: "arrow-ipc",
  },
  diagnostics: {
    rmse: 1.25,
    "condition-number": Number.POSITIVE_INFINITY,
    mae: 37.5,
    elasticity: -0.42,
    "r-squared": 0.83,
  },
  diagnosticUnits: { "r-squared": "1", "condition-number": "1", rmse: "kg", mae: "c[GBP]" },
  gateVerdicts: [
    { name: "rmse", threshold: 2, unit: "kg", direction: "atMost", observed: 1.25, passed: true },
    { name: "elasticity", threshold: -1, direction: "atLeast", observed: -0.42, passed: true },
    { name: "r-squared", threshold: 0.7, unit: "1", direction: "atLeast", observed: 0.83, passed: true },
  ],
  status: "registered",
  timing: {
    submittedAt: "2026-10-13T08:00:00+00:00",
    startedAt: "2026-10-13T08:00:02+00:00",
    completedAt: "2026-10-13T08:06:40+00:00",
    durationMs: 398000,
  },
  cost: null,
  annotations: {},
  registeredAt: "2026-10-13T08:06:41+00:00",
};

// A provider's refusal (§5.4, §5.7.1): it was handed a fit it will not run
// and said why. It ran nothing, so there is no artifact, no diagnostic and
// no verdict, and the refusal is the record.
const refusedOutcome = {
  compositeKey: { ...primaryKey, seed: 20261205 },
  artifactRef: null,
  diagnostics: {},
  gateVerdicts: [],
  status: "refused",
  refusal: {
    class: "providerRefused",
    reason: "seed-not-supported",
    detail: "this provider fits deterministically and accepts no seed but +0",
  },
  timing: {
    submittedAt: "2026-12-05T10:00:00+00:00",
    startedAt: null,
    completedAt: "2026-12-05T10:00:01+00:00",
    durationMs: null,
  },
  cost: null,
  annotations: {},
  registeredAt: "2026-12-05T10:00:02+00:00",
};

const unitsSubmission = {
  ...submission,
  seed: 20261013,
  // Out of order on purpose; one gate states no unit.
  gates: [
    { name: "rmse", threshold: 2, unit: "kg", direction: "atMost" },
    { name: "elasticity", threshold: -1, direction: "atLeast" },
    { name: "r-squared", threshold: 0.7, unit: "1", direction: "atLeast" },
  ],
};

const query = {
  // Out of order on purpose.
  specHashes: [altSpecHash, specHash],
  vintages: [holdoutPin, panelPin],
  statuses: ["registered", "approved", "accepted"],
  batchId: batch.batchId,
  page: { cursor: null, limit: 50 },
};

const queryAny = {
  specHashes: [],
  vintages: [],
  statuses: [],
  batchId: null,
  page: { cursor: "b3V0Y29tZS1jdXJzb3ItMg", limit: 1000 },
};

const filledPage = { outcomes: [gateFailedOutcome, outcome], nextCursor: "b3V0Y29tZS1jdXJzb3ItMg" };
const lastPage = { outcomes: [outcome], nextCursor: null };
/** A fit by a provider that states no units, beside one by a provider that
 *  does: a provider reports a diagnostic one way, so the two are not one. */
const unitlessOutcome = {
  ...gateFailedOutcome,
  compositeKey: { ...secondaryKey, providerId: "reference-mean" },
};
const unitsPage = { outcomes: [unitlessOutcome, unitsOutcome], nextCursor: null };

const score = {
  artifactKeyHash: compositeKeyHash(primaryKey),
  input: holdoutPin,
  outputDatasetId: "quarterly-holdout-predictions",
};

// ── what the units fit said, and what was said about it (§5.8, §5.9) ─
//
// Both are keyed by the fit `outcome-units` records, so a reader holding the
// three documents can join them by `compositeKeyHash` alone. Quantities and
// rows are authored out of order; the emitter sorts them.

const snapshot = {
  compositeKey: unitsKey,
  quantities: [
    { name: "uplift", scope: "promotion", unit: "c[GBP]", value: { kind: "interval", low: 1.5, high: 4.25 } },
    { name: "elasticity", scope: "price", unit: "1", value: { kind: "scalar", value: -0.42 } },
    { name: "seasonality", value: { kind: "categorical", label: "weekly" } },
    { name: "elasticity", scope: "promotion", unit: "1", value: { kind: "scalar", value: 0.18 } },
    {
      name: "forecast-error",
      unit: "kg",
      // Out of order on purpose: a distribution's buckets are a map.
      value: { kind: "distribution", buckets: { p90: 0.9, p10: -0.8, p50: 0.05 } },
    },
    { name: "intercept", unit: "kg", value: { kind: "scalar", value: 12.5 } },
  ],
  recordedAt: "2026-10-13T08:07:02+00:00",
};

// A snapshot that reports nothing: conformant, and distinct from no snapshot.
const emptySnapshot = { compositeKey: primaryKey, quantities: [], recordedAt: "2026-07-20T09:48:00+00:00" };

// The identity of the criteria set is the judging party's, minted over an
// encoding this specification does not define (§5.9); the corpus needs only an
// opaque, stable value, so it digests a fixed label.
const criteriaHash = sha256Hex("an example criteria set");

const card = {
  compositeKey: unitsKey,
  criteriaHash,
  rows: [
    {
      criterionId: "uplift-band",
      force: { kind: "hard" },
      source: "experiment:2026-q2",
      strength: "typical",
      verdict: { kind: "fail" },
      value: { kind: "interval", low: 1.5, high: 4.25 },
      margin: -0.75,
    },
    {
      criterionId: "elasticity-price-sign",
      force: { kind: "hard" },
      source: "norm:price-response",
      strength: "firm",
      verdict: { kind: "pass" },
      value: { kind: "scalar", value: -0.42 },
      margin: 0.42,
    },
    {
      criterionId: "seasonality-shape",
      force: { kind: "report" },
      source: "modeller",
      strength: "weak",
      verdict: { kind: "pass" },
      value: { kind: "categorical", label: "weekly" },
    },
    {
      criterionId: "elasticity-promotion-band",
      force: { kind: "soft", weight: 0.5 },
      source: "experiment:2026-q2",
      strength: "typical",
      verdict: { kind: "fail" },
      value: { kind: "scalar", value: 0.18 },
      margin: -0.03,
    },
  ],
  recordedAt: "2026-10-13T08:07:03+00:00",
};

// The mismatched unit: a criterion stated in grams over a quantity the
// snapshot reports in kilograms is not compared and not converted (§3.5), so
// its row is `unevaluated` and carries neither value nor margin. Beside it, a
// distribution, which is carried and never compared: read, so its value is
// shown, and unevaluated all the same.
const unitMismatchCard = {
  compositeKey: unitsKey,
  criteriaHash,
  rows: [
    {
      criterionId: "intercept-band",
      force: { kind: "hard" },
      source: "norm:intercept",
      strength: "firm",
      verdict: { kind: "unevaluated", reason: "the criterion is stated in 'g' but the quantity is reported in 'kg'" },
    },
    {
      criterionId: "forecast-error-band",
      force: { kind: "soft", weight: 1 },
      source: "modeller",
      strength: "weak",
      verdict: { kind: "unevaluated", reason: "a distribution is carried, never compared" },
      value: { kind: "distribution", buckets: { p50: 0.05, p10: -0.8, p90: 0.9 } },
    },
  ],
  recordedAt: "2026-10-13T08:07:04+00:00",
};

// Rows that name the quantity they read (§5.9): a reader holding this card
// and `output-snapshot/snapshot` joins each row to its value by name and
// scope without the criteria set, and reads the unit of a margin off the
// row. A quantity of the whole model with no unit names neither, by
// omission. The unit-mismatch row read nothing, so it names nothing.
const quantityCard = {
  compositeKey: unitsKey,
  criteriaHash,
  rows: [
    {
      criterionId: "uplift-band",
      force: { kind: "hard" },
      source: "experiment:2026-q2",
      strength: "typical",
      verdict: { kind: "fail" },
      value: { kind: "interval", low: 1.5, high: 4.25 },
      margin: -0.75,
      quantity: { name: "uplift", scope: "promotion", unit: "c[GBP]" },
    },
    {
      criterionId: "seasonality-shape",
      force: { kind: "report" },
      source: "modeller",
      strength: "weak",
      verdict: { kind: "pass" },
      value: { kind: "categorical", label: "weekly" },
      quantity: { name: "seasonality" },
    },
    {
      criterionId: "intercept-band",
      force: { kind: "hard" },
      source: "norm:intercept",
      strength: "firm",
      verdict: { kind: "unevaluated", reason: "the criterion is stated in 'g' but the quantity is reported in 'kg'" },
    },
    {
      criterionId: "elasticity-price-sign",
      force: { kind: "hard" },
      source: "norm:price-response",
      strength: "firm",
      verdict: { kind: "pass" },
      value: { kind: "scalar", value: -0.42 },
      margin: 0.42,
      quantity: { name: "elasticity", scope: "price", unit: "1" },
    },
  ],
  recordedAt: "2026-10-13T08:07:05+00:00",
};

// Quantities a routine computed after the fit, each citing it (§5.8), and the
// verdicts reached through them (§5.9). A routine's definition is its
// emitter's and does not cross, so its address, like `criteriaHash`, digests a
// fixed label.
const decomposition = (version) => ({
  name: "additive-decomposition",
  version,
  definitionHash: address(`an example additive decomposition, version ${version}`),
});
const responseCurve = {
  name: "response-curve",
  version: "1.3",
  definitionHash: address("an example response curve, version 1.3"),
};

const routineSnapshot = {
  compositeKey: unitsKey,
  // Out of order on purpose. The two shares were computed under two versions of
  // one routine; the intercept is read off the artifact and cites nothing.
  quantities: [
    { name: "share", scope: "promotion", unit: "1", value: { kind: "scalar", value: 0.25 }, routine: decomposition("1") },
    { name: "share", scope: "price", unit: "1", value: { kind: "scalar", value: 0.75 }, routine: decomposition("2") },
    { name: "intercept", unit: "kg", value: { kind: "scalar", value: 12.5 } },
    {
      name: "saturation",
      scope: "promotion",
      unit: "c[GBP]",
      value: { kind: "interval", low: 120, high: 180.5 },
      routine: responseCurve,
    },
  ],
  recordedAt: "2026-10-13T08:07:06+00:00",
};

// Four rows over that snapshot. One reads one routine's value. One orders the
// price's share against the promotion's, so it read no one quantity and names
// both versions behind the two. One read a value its judging party does not
// act on: it cites the routine all the same, and the reason is that party's
// own diagnostic text. The last read a quantity that cites no routine.
const routineCard = {
  compositeKey: unitsKey,
  criteriaHash,
  rows: [
    {
      criterionId: "share-price-band",
      force: { kind: "hard" },
      source: "experiment:2026-q2",
      strength: "typical",
      verdict: { kind: "pass" },
      value: { kind: "scalar", value: 0.75 },
      margin: 0.25,
      quantity: { name: "share", scope: "price", unit: "1" },
      routines: [decomposition("2")],
    },
    {
      criterionId: "share-ordering",
      force: { kind: "soft", weight: 0.5 },
      source: "modeller",
      strength: "weak",
      verdict: { kind: "pass" },
      margin: 0.5,
      // Out of order on purpose.
      routines: [decomposition("2"), decomposition("1")],
    },
    {
      criterionId: "saturation-promotion-band",
      force: { kind: "hard" },
      source: "norm:saturation",
      strength: "firm",
      verdict: { kind: "unevaluated", reason: "routine response-curve@1.3 is registered, and only a validated routine's quantities act" },
      value: { kind: "interval", low: 120, high: 180.5 },
      quantity: { name: "saturation", scope: "promotion", unit: "c[GBP]" },
      routines: [responseCurve],
    },
    {
      criterionId: "intercept-band",
      force: { kind: "hard" },
      source: "norm:intercept",
      strength: "firm",
      verdict: { kind: "pass" },
      value: { kind: "scalar", value: 12.5 },
      margin: 2.5,
      quantity: { name: "intercept", unit: "kg" },
    },
  ],
  recordedAt: "2026-10-13T08:07:07+00:00",
};

// ── the spec-hash family (§4.5, §9.4) ────────────────────────────────
//
// Minting is only ever done inside a submission, so these are ordinary
// `fitSubmission` documents that differ from one another in exactly one
// member — the rendered payload. Everything else is held constant so a
// reader comparing two of them sees the rule and nothing else.
//
// `canonicalForm` and `permutedForm` are the SAME specification authored
// two ways. Their documents differ; their `specHash` does not. That pair
// is the family's reason for existing.

const mintingSubmission = (rendered, algorithm = specHashAlgorithm, mint = mintSpecHash) => ({
  vintage: panelPin,
  specPayload: rendered,
  specHash: mint(rendered),
  specHashAlgorithm: algorithm,
  providerKind: "reference-linear",
  seed: 20260720,
  gates: [],
  submitterClass: "human",
});

/** Already canonical: the rule is a normalisation, so this is its fixed point. */
const canonicalForm =
  '{"family":"linear","prior":{"scale":2.5},"response":"units","terms":["price","promotion","seasonality"]}';

/** The same value, members permuted at every level and indented. The term
 *  list is deliberately NOT permuted: an array's order is data, and
 *  permuting it would be a different specification, not a different
 *  rendering of this one. */
const permutedForm = `{
  "terms": [ "price", "promotion", "seasonality" ],
  "response": "units",
  "prior": { "scale": 2.5 },
  "family": "linear"
}`;

/** Number normalisation: negative zero, an exponent, a trailing zero, a
 *  value that keeps its exponent, and — the guidance §4.5 gives for a
 *  value outside binary64 — a large integer carried as a string. */
const numberForms =
  '{"zero":-0,"exponent":1e3,"trailing":1.50,"tiny":1e-7,' +
  '"identifier":"+9007199254740993","ratio":0.1,"negative":-2.5e-3,"integral":42.0}';

/** Escaping, literal non-ASCII, and the ordering edge case: keys sort by
 *  UTF-16 CODE UNIT (§3.1 r12), so the astral key sorts BEFORE U+FFFD.
 *  Sorting by code point would put it after — the one permutation that
 *  distinguishes the two rules. */
const unicodeForms =
  '{"quote":"a \\"quoted\\" term","backslash":"a\\\\b","control":"tab\\there",' +
  '"nonAscii":"naïve — αβγ","astral":"😀",' +
  '"�":"replacement-key","𐀀":"astral-key"}';

/** Nesting: an empty object, an empty array, a null, a boolean, and an
 *  array of objects whose ORDER is preserved while each element's
 *  members sort. */
const nestedForms =
  '{"model":{"terms":[{"name":"price","transform":{"shift":1,"kind":"log"}},' +
  '{"transform":null,"name":"promotion"}],"intercept":true},"notes":[],"meta":{},"version":"2"}';

/** Safe-integer boundary (§4.5): ±(2^53 - 1) are accepted; ±2^53 are refused. */
const safeIntegerBoundaryForm = '{"maxSafe":9007199254740991,"minSafe":-9007199254740991}';

const mintingForms = {
  "spec-hash/canonical-form": canonicalForm,
  "spec-hash/permuted-form": permutedForm,
  "spec-hash/numbers": numberForms,
  "spec-hash/safe-integer-boundary": safeIntegerBoundaryForm,
  "spec-hash/unicode": unicodeForms,
  "spec-hash/nested": nestedForms,
};

/** The imported pipeline documents, keyed by the vector each becomes:
 *  `pipeline/empty` there is `spec-hash/pipeline-empty` here. The digest
 *  the source corpus records is checked against this emitter's own
 *  recomputation, so an import that drifted from its bytes cannot emit. */
const pipelineForms = Object.fromEntries(
  pipelineImport.vectors.map((v) => {
    if (mintPipelineHash(v.canonical) !== v.digest)
      throw new Error(`${v.id}: the imported document digests to ${mintPipelineHash(v.canonical)}, its source records ${v.digest}`);
    return [`spec-hash/${v.id.replace("/", "-")}`, v.canonical];
  }),
);

const refusals = {
  "envelope-version-mismatch": { class: "envelopeVersionMismatch", received: 2, accepted: [1] },
  "unknown-document-kind": {
    class: "unknownDocumentKind",
    kind: "assemblyRequest",
    known: ["fitOutcome", "fitSubmission", "refusal"],
  },
  "invalid-submission": { class: "invalidSubmission", reason: "gate 'coverage' declared twice" },
  "invalid-query": { class: "invalidQuery", reason: "page.limit must be between 1 and 1000" },
  "unknown-provider": {
    class: "unknownProvider",
    kind: "hierarchical-bayes",
    known: ["reference-linear", "reference-mean", "reference-null"],
  },
  "budget-denied": { class: "budgetDenied", quota: 5000, spent: 5127.25, unit: "core-seconds" },
  "gate-failed": { class: "gateFailed", verdicts: gateFailedOutcome.gateVerdicts },
  "policy-refused": { class: "policyRefused", rule: "agent-submissions-require-approved-vintage" },
  "scope-unavailable": { class: "scopeUnavailable" },
  forbidden: { class: "forbidden", reason: "the caller's role does not permit submission" },
  "not-found": { class: "notFound", what: "outcome", id: compositeKeyHash(secondaryKey) },
  "substrate-unavailable": { class: "substrateUnavailable", surface: "scoring" },
  "score-refused": {
    class: "scoreRefused",
    reason: "input-schema-mismatch",
    detail: "column 'promotion' absent from the input vintage",
  },
  "storage-failure": { class: "storageFailure", reason: "object store returned 503 after 3 attempts" },
  unspecified: { class: "unspecified", message: "the executor reached a condition it has no class for" },
  // §5.3's gate rule: a threshold in grams against an error reported in
  // kilograms is refused by name, never converted.
  "gate-unit-mismatch": { class: "gateUnitMismatch", name: "rmse", unit: "g", reported: "kg" },
  // §5.6, §5.7.1: a provider that declines to score answers no, and says
  // why — not `scoreRefused` with `provider-failed`, which says it did not
  // answer at all.
  "provider-refused": {
    class: "providerRefused",
    reason: "input-outside-fitted-range",
    detail: "the provider does not extrapolate: 'price' in the input vintage exceeds the fitted range",
  },
};

// ── refusals decided against executor state (§7.9, §9.1.1) ───────────
//
// Each entry is a whole index entry but for its `sha256`, plus the request
// document. `state` names documents of this corpus the executor has already
// answered with; the request is conformant and only that state condemns it.
// Each request is one change away from a request the state does not
// condemn, or, where the state condemns every request of its kind, the
// state is one document away: that is the control §9.1.1 asks for.

/** Submissions with no gates: the state then says everything about the
 *  provider that could condemn them. */
const gatelessSubmission = { ...submission, gates: [] };

/** A score request every document the score vectors state would answer:
 *  the registered outcome of `registry-query/page`, over the vintage
 *  `vintage-ref/resolved` resolves. */
const panelScore = {
  artifactKeyHash: compositeKeyHash(primaryKey),
  input: panelPin,
  outputDatasetId: "quarterly-panel-predictions",
};

const statefulRejects = [
  {
    id: "vintage-ref/stateful-content-ref-mismatch",
    family: "vintage-ref",
    state: ["vintage-ref/resolved.json"],
    reject: "vintage-content-ref-mismatch",
    refusal: "invalidSubmission",
    description:
      "`vintage-ref/ref` carrying another content hash, put to an executor that resolves the vintage as `vintage-ref/resolved` states. The document is conformant and only that resolution condemns it: the submitter believes it pinned bytes the executor does not hold, so the executor refuses rather than prefer either side (§5.2).",
    request: envelope("vintageRef", {
      ...panelRef,
      contentRef: { ...panelRef.contentRef, hash: address("quarterly-panel version 7, as another party holds it") },
    }),
  },
  {
    id: "vintage-ref/stateful-row-count-mismatch",
    family: "vintage-ref",
    state: ["vintage-ref/resolved.json"],
    reject: "vintage-content-ref-mismatch",
    refusal: "invalidSubmission",
    description:
      "`vintage-ref/ref` stating one row more, under the same format and content hash, put to an executor that resolves the vintage as `vintage-ref/resolved` states. The document is conformant and only the row count that resolution states condemns it: one party is wrong about bytes both name, and the executor does not choose which. The control is this request with a `null` `rowCount`, which says the submitter does not know and contradicts nothing, so an executor that refuses it has read not knowing as disagreeing (§5.2).",
    request: envelope("vintageRef", {
      ...panelRef,
      contentRef: { ...panelRef.contentRef, rowCount: panelRef.contentRef.rowCount + 1 },
    }),
  },
  {
    id: "registry-query/stateful-cursor-invalid",
    family: "registry-query",
    state: ["registry-query/page.json"],
    reject: "query-cursor-invalid",
    refusal: "invalidQuery",
    description:
      "`registry-query/query-any` with a cursor the executor never issued: the one it has issued is the `nextCursor` of `registry-query/page`. The document is conformant and only that state condemns it. An executor that restarts from the first page instead turns the caller's paging loop into an infinite one (§5.5).",
    request: envelope("registryQuery", {
      ...queryAny,
      page: { ...queryAny.page, cursor: "b3V0Y29tZS1jdXJzb3ItOQ" },
    }),
  },
  {
    id: "registry-query/stateful-cursor-constructed",
    family: "registry-query",
    state: ["registry-query/page.json"],
    reject: "query-cursor-invalid",
    refusal: "invalidQuery",
    description:
      "`registry-query/query-any` with a cursor a caller built: the unpadded base64url of the `compositeKeyHash` of the first outcome of `registry-query/page`. It decodes, and names an outcome the executor has registered, but the one cursor that page says it has issued is another. An executor that pages from any cursor it can decode answers it, and has taken a position the caller chose for one it gave out (§5.5).",
    request: envelope("registryQuery", {
      ...queryAny,
      page: { ...queryAny.page, cursor: Buffer.from(compositeKeyHash(primaryKey), "utf8").toString("base64url") },
    }),
  },
  {
    id: "registry-query/stateful-cursor-other-query",
    family: "registry-query",
    state: ["registry-query/page.json", "registry-query/query-any.json"],
    reject: "query-cursor-invalid",
    refusal: "invalidQuery",
    description:
      "`registry-query/query-any` narrowed to one vintage, with the cursor `registry-query/page` says the executor issued and `registry-query/query-any` says it was issued for. The document is conformant and only that state condemns it. Both queries match the same outcomes, so an executor that goes by the position alone answers with a sound-looking page; it is still another query. The cursor's text is a stand-in for the one the executor under test issues (§9.1.1). The control is the cursor's own query, at the `limit` the cursor was issued under and at another (§5.5).",
    request: envelope("registryQuery", { ...queryAny, vintages: [panelPin] }),
  },
  {
    id: "vintage-ref/stateful-not-found",
    family: "vintage-ref",
    state: ["vintage-ref/resolved.json"],
    reject: "vintage-not-found",
    refusal: "notFound",
    description:
      "A pin on a dataset the executor does not hold: the one vintage it resolves is the one `vintage-ref/resolved` states. The document is conformant and only that state condemns it. An executor that answers with the vintage it does hold has substituted evidence nobody asked for (§5.2).",
    request: envelope("vintageRef", holdoutPin),
  },
  {
    id: "fit-submission/stateful-gate-unit-mismatch",
    family: "fit-submission",
    state: ["vintage-ref/resolved.json", "refusal/unknown-provider.json", "fit-outcome/outcome-units.json"],
    reject: "submission-gate-unit-mismatch",
    refusal: "gateUnitMismatch",
    description:
      "`fit-submission/submission-gate-unit` under another seed, its `rmse` threshold restated in grams, put to an executor whose provider reports `rmse` in kilograms, as `fit-outcome/outcome-units` states. The document is conformant and only that report condemns it. The two thresholds are one mass, which is what an executor that converts would see; it refuses rather than compare across units (§5.3).",
    request: envelope("fitSubmission", {
      ...unitsSubmission,
      seed: 20261230,
      gates: unitsSubmission.gates.map((g) => (g.name === "rmse" ? { ...g, threshold: 2000, unit: "g" } : g)),
    }),
  },
  {
    id: "fit-submission/stateful-provider-unknown",
    family: "fit-submission",
    state: ["vintage-ref/resolved.json", "refusal/unknown-provider.json"],
    reject: "submission-provider-unknown",
    refusal: "unknownProvider",
    description:
      "A submission naming a provider kind the executor does not compose: the kinds it composes are the `known` of `refusal/unknown-provider`. The document is conformant, since provider kinds are a deployment's own (§7.3), and only that composition condemns it. An executor that fits it with a provider it does have has run another model under this one's name.",
    request: envelope("fitSubmission", { ...gatelessSubmission, providerKind: "hierarchical-bayes" }),
  },
  {
    id: "fit-submission/stateful-budget-spent",
    family: "fit-submission",
    state: ["vintage-ref/resolved.json", "refusal/unknown-provider.json", "refusal/budget-denied.json"],
    reject: "submission-budget-spent",
    refusal: "budgetDenied",
    description:
      "A submission put to an executor whose quota is spent, as `refusal/budget-denied` states. The document is conformant and only the spend condemns it: the executor refuses the item before it runs, and never registers it as a failed fit (§5.3).",
    request: envelope("fitSubmission", gatelessSubmission),
  },
  {
    id: "score-request/stateful-artifact-not-found",
    family: "score-request",
    state: ["vintage-ref/resolved.json", "registry-query/page.json"],
    reject: "score-artifact-not-found",
    refusal: "notFound",
    description:
      "A score request naming a fit the executor has not registered: the outcomes it has registered are those of `registry-query/page`, and this key differs from one of them in its seed. The document is conformant and only that state condemns it. An executor that scores with the artifact of the nearest fit has answered for another model (§5.6).",
    request: envelope("scoreRequest", {
      ...panelScore,
      artifactKeyHash: compositeKeyHash({ ...primaryKey, seed: 20261230 }),
    }),
  },
  {
    id: "score-request/stateful-input-unavailable",
    family: "score-request",
    state: ["vintage-ref/resolved.json", "registry-query/page.json"],
    reject: "score-input-unavailable",
    refusal: "scoreRefused",
    description:
      "A score request over a version of the input the executor does not hold: it resolves version 7 of the dataset, as `vintage-ref/resolved` states, and the request names version 8. The document is conformant and only that state condemns it. The reason is `input-unavailable` (§7.8): an executor that scores the latest version it holds has predicted from data nobody named (§5.6).",
    request: envelope("scoreRequest", { ...panelScore, input: { ...panelPin, version: 8 } }),
  },
  {
    id: "score-request/stateful-surface-unavailable",
    family: "score-request",
    state: ["vintage-ref/resolved.json", "registry-query/page.json", "refusal/substrate-unavailable.json"],
    reject: "score-surface-unavailable",
    refusal: "substrateUnavailable",
    description:
      "A score request put to an executor that does not score, as `refusal/substrate-unavailable` states. It has registered the outcome and resolves the input, so only the missing capability condemns the request, and `notFound` would tell the caller to look for something that is there (§5.7.1).",
    request: envelope("scoreRequest", panelScore),
  },
];

// The key a submission is registered under, which is the executor's own
// resolution of the vintage and never the ref the submission carried
// (§4.3, §9.1.2). In each, the ref carried is the one the OTHER state
// would give, so an executor that keys by what it was handed registers
// exactly the other vector's key.
const statefulAccepts = [
  {
    id: "fit-submission/stateful-key-own-rows-unknown",
    family: "fit-submission",
    state: ["vintage-ref/resolved-rows-unknown.json", "refusal/unknown-provider.json"],
    key: "fit-outcome/composite-key-rows-unknown.json",
    description:
      "A submission whose vintage states a row count, put to an executor that resolves the vintage to the same bytes and does not know the count, as `vintage-ref/resolved-rows-unknown` states. The two match, so the item is accepted, and the fit is registered under the executor's own resolution: the `rowCount` in its key is `null`. An executor that keys by the ref it was handed, or fills in the count the submitter stated, gives the fit the key of `fit-outcome/composite-key` instead (§4.3).",
    request: envelope("fitSubmission", { ...gatelessSubmission, vintage: panelRef }),
  },
  {
    id: "fit-submission/stateful-key-caller-rows-unknown",
    family: "fit-submission",
    state: ["vintage-ref/resolved.json", "refusal/unknown-provider.json"],
    key: "fit-outcome/composite-key.json",
    description:
      "A submission whose vintage names the bytes and states no row count, put to an executor that knows it, as `vintage-ref/resolved` states. The two match, so the item is accepted, and the fit is registered under the executor's own resolution: the count is in its key though the submitter did not know it. An executor that keys by the ref it was handed gives the fit the key of `fit-outcome/composite-key-rows-unknown` instead (§4.3).",
    request: envelope("fitSubmission", { ...gatelessSubmission, vintage: panelRefRowsUnknown }),
  },
];

const statefulVectors = [
  ...statefulRejects.map((v) => ({ ...v, kind: "stateful-reject" })),
  ...statefulAccepts.map((v) => ({ ...v, kind: "stateful-accept" })),
];

const statefulFile = (v) => `${v.id}.json`;

/** A stateful vector's index entry, in the manifest's own formatting. Every
 *  other entry is written by its author; these are emitted, so the state an
 *  entry states, and the refusal or the key, cannot drift from the request. */
const statefulEntry = (v) =>
  [
    ["id", str(v.id)],
    ["family", str(v.family)],
    ["profile", str("executor")],
    ["kind", str(v.kind)],
    ["file", str(statefulFile(v))],
    ["sha256", str(sha256Hex(v.request))],
    ["state", `[ ${v.state.map(str).join(", ")} ]`],
    ...["reject", "refusal", "key"].filter((name) => v[name]).map((name) => [name, str(v[name])]),
    ["description", str(v.description)],
  ]
    .map(([name, value]) => `      ${str(name)}: ${value}`)
    .join(",\n");

// ── the documents ────────────────────────────────────────────────────

const documents = () => {
  const out = {
    // The envelope family's own vector: the smallest complete document
    // there is, so the version-negotiation vectors beside it differ from
    // it in exactly one member.
    "envelope/v1.json": envelope("vintageRef", { datasetId: "minimal", version: 1, contentRef: null }),

    "vintage-ref/ref.json": envelope("vintageRef", panelRef),
    "vintage-ref/ref-unpinned.json": envelope("vintageRef", panelPin),
    "vintage-ref/resolved.json": envelope("resolvedVintage", {
      ref: panelRef,
      createdAt: "2026-07-19T22:04:00+00:00",
      isLatest: true,
    }),
    "vintage-ref/resolved-rows-unknown.json": envelope("resolvedVintage", {
      ref: panelRefRowsUnknown,
      createdAt: "2026-07-19T22:04:00+00:00",
      isLatest: true,
    }),

    "fit-submission/submission.json": envelope("fitSubmission", submission),
    "fit-submission/batch.json": envelope("fitSubmissionBatch", batch),
    "fit-submission/receipt.json": envelope("submissionReceipt", receipt),
    "fit-submission/submission-gate-unit.json": envelope("fitSubmission", unitsSubmission),

    "fit-outcome/composite-key.json": envelope("compositeKey", primaryKey),
    "fit-outcome/composite-key-rows-unknown.json": envelope("compositeKey", rowsUnknownKey),
    "fit-outcome/outcome.json": envelope("fitOutcome", outcome),
    "fit-outcome/outcome-gate-failed.json": envelope("fitOutcome", gateFailedOutcome),
    "fit-outcome/outcome-units.json": envelope("fitOutcome", unitsOutcome),
    "fit-outcome/outcome-refused.json": envelope("fitOutcome", refusedOutcome),

    "registry-query/query.json": envelope("registryQuery", query),
    "registry-query/query-any.json": envelope("registryQuery", queryAny),
    "registry-query/page.json": envelope("outcomePage", filledPage),
    "registry-query/page-last.json": envelope("outcomePage", lastPage),
    "registry-query/page-units.json": envelope("outcomePage", unitsPage),

    "score-request/request.json": envelope("scoreRequest", score),

    "output-snapshot/snapshot.json": envelope("outputSnapshot", snapshot),
    "output-snapshot/snapshot-empty.json": envelope("outputSnapshot", emptySnapshot),
    "output-snapshot/snapshot-routine.json": envelope("outputSnapshot", routineSnapshot),

    "scorecard/scorecard.json": envelope("scorecard", card),
    "scorecard/scorecard-unit-mismatch.json": envelope("scorecard", unitMismatchCard),
    "scorecard/scorecard-quantity.json": envelope("scorecard", quantityCard),
    "scorecard/scorecard-routine.json": envelope("scorecard", routineCard),
  };

  for (const [slug, value] of Object.entries(refusals)) {
    out[`refusal/${slug}.json`] = envelope("refusal", value);
  }

  for (const [id, canonical] of Object.entries(pipelineForms)) {
    out[`${id}.json`] = envelope(
      "fitSubmission",
      mintingSubmission(canonical, PIPELINE_HASH_ALGORITHM, mintPipelineHash),
    );
  }

  for (const [id, rendered] of Object.entries(mintingForms)) {
    out[`${id}.json`] = envelope("fitSubmission", mintingSubmission(rendered));
  }

  for (const v of statefulVectors) out[statefulFile(v)] = v.request;

  return out;
};

/** The digest a `hash` vector's manifest entry records. Two recomputations
 *  live here, and §9.4 is the table that says which family asks for
 *  which: a composite-key content address (§4.3), or a minted `specHash`
 *  (§4.5). */
const hashVectorDigests = () => {
  const out = {
    "fit-outcome/composite-key": compositeKeyHash(primaryKey),
    "fit-outcome/composite-key-rows-unknown": compositeKeyHash(rowsUnknownKey),
    "fit-outcome/outcome": compositeKeyHash(outcome.compositeKey),
    "fit-outcome/outcome-gate-failed": compositeKeyHash(gateFailedOutcome.compositeKey),
    "fit-outcome/outcome-units": compositeKeyHash(unitsOutcome.compositeKey),
    "fit-outcome/outcome-refused": compositeKeyHash(refusedOutcome.compositeKey),
    // The same recomputation, over the same key: a snapshot and a scorecard
    // name the fit they are about exactly as its outcome does (§5.8, §5.9).
    "output-snapshot/snapshot": compositeKeyHash(snapshot.compositeKey),
    "scorecard/scorecard": compositeKeyHash(card.compositeKey),
  };
  for (const [id, rendered] of Object.entries(mintingForms)) out[id] = mintSpecHash(rendered);
  for (const [id, canonical] of Object.entries(pipelineForms)) out[id] = mintPipelineHash(canonical);
  return out;
};

/** §4.5 step 2's intermediate, written into the manifest so a diverging
 *  implementation can see WHERE it diverged (§9.4). */
const canonicalPayloads = () =>
  Object.fromEntries([
    ...Object.entries(mintingForms).map(([id, rendered]) => [id, canonicalSpecPayload(rendered)]),
    // An imported pipeline document is already canonical: its intermediate is itself.
    ...Object.entries(pipelineForms),
  ]);

// ── run ──────────────────────────────────────────────────────────────

const write = process.argv.includes("--write");
const selfTest = process.argv.includes("--self-test");
const manifest = JSON.parse(readFileSync(join(here, "manifest.json"), "utf8"));
const emitted = documents();

let failures = 0;
let checked = 0;
const fail = (message) => {
  failures += 1;
  console.error(`FAIL ${message}`);
};

/** Refresh the index's DERIVED fields in place, preserving its hand
 *  formatting. `--write` exists for a deliberate specification change,
 *  and such a change moves every digest at once; an index left stating
 *  the old ones is a corpus whose own checker cannot start, and hand-
 *  transcribing them is the step that goes wrong. Nothing here is a
 *  judgement — every value rewritten is recomputed and re-checked
 *  independently on an ordinary run, by this script against its own
 *  output and by validate.mjs against the bytes on disk. */
function refreshManifest() {
  const path = join(here, "manifest.json");
  const digests = hashVectorDigests();
  const canonical = canonicalPayloads();
  let id = null;

  const rewritten = readFileSync(path, "utf8")
    .split("\n")
    .map((line) => {
      const declared = /^\s*"id":\s*"([^"]+)"/.exec(line);
      if (declared) {
        id = declared[1];
        return line;
      }
      const entry = manifest.vectors.find((v) => v.id === id);
      if (!entry) return line;

      const restate = (key, value) =>
        `${/^\s*/.exec(line)[0]}${JSON.stringify(key)}: ${JSON.stringify(value)}${line.trimEnd().endsWith(",") ? "," : ""}`;

      if (/^\s*"sha256":/.test(line))
        return restate("sha256", createHash("sha256").update(readFileSync(join(here, entry.file))).digest("hex"));
      if (/^\s*"digest":/.test(line) && digests[id]) return restate("digest", digests[id]);
      if (/^\s*"canonicalPayload":/.test(line) && canonical[id]) return restate("canonicalPayload", canonical[id]);
      return line;
    })
    .join("\n");

  writeFileSync(path, rewritten, "utf8");
}

/** Write each stateful entry into the index: in place where it is
 *  already enumerated, otherwise after the last vector of its family, so
 *  that no other entry's lines move. */
function writeStatefulEntries() {
  const path = join(here, "manifest.json");
  const lines = readFileSync(path, "utf8").split("\n");
  const entryAt = (at) => ({ open: at - 1, close: lines.findIndex((line, i) => i > at && /^    \},?$/.test(line)) });
  for (const v of statefulVectors) {
    const entry = statefulEntry(v).split("\n");
    const present = lines.indexOf(`      "id": ${str(v.id)},`);
    if (present >= 0) {
      const { open, close } = entryAt(present);
      lines.splice(open + 1, close - open - 1, ...entry);
      continue;
    }
    const last = lines.findLastIndex((line) => line.startsWith(`      "id": "${v.family}/`));
    if (last < 0) throw new Error(`the index holds no '${v.family}' vector to place ${v.id} after`);
    const { close } = entryAt(last);
    // After an entry that ends the list, that entry needs the comma instead.
    if (lines[close] === "    }") lines.splice(close, 1, "    },", "    {", ...entry, "    }");
    else lines.splice(close + 1, 0, "    {", ...entry, "    },");
  }
  writeFileSync(path, lines.join("\n"), "utf8");
}

if (write) {
  for (const [file, document] of Object.entries(emitted)) writeFileSync(join(here, file), document, "utf8");
  refreshManifest();
  writeStatefulEntries();
  console.log(`wrote ${Object.keys(emitted).length} documents, refreshed the index's derived fields and wrote its ${statefulVectors.length} stateful entries`);
  process.exit(0);
}

// 1. Every emitted document reproduces the committed bytes exactly.
for (const [file, document] of Object.entries(emitted)) {
  const committed = readFileSync(join(here, file), "utf8");
  checked += 1;

  if (committed !== document) {
    fail(`${file}\n  committed: ${committed}\n  emitted  : ${document}`);
  } else if (!selfTest) {
    console.log(`ok   ${file}`);
  }
}

// 2. The digests the manifest records are reproducible from these bytes —
//    otherwise the corpus and its own index disagree.
for (const [file, document] of Object.entries(emitted)) {
  const entry = manifest.vectors.find((v) => v.file === file);
  if (!entry) fail(`${file} is not enumerated by the manifest`);
  else if (sha256Hex(document) !== entry.sha256)
    fail(`${file} digest ${sha256Hex(document)} != manifest ${entry.sha256}`);
}

// 3. Every `hash` vector's identity digest, recomputed from the composite
//    key rather than read off the document (§4.3).
for (const [id, digest] of Object.entries(hashVectorDigests())) {
  const entry = manifest.vectors.find((v) => v.id === id);
  if (!entry) fail(`${id} is not enumerated by the manifest`);
  else if (entry.kind !== "hash") fail(`${id} should be a hash vector, manifest says '${entry.kind}'`);
  else if (entry.digest !== digest) fail(`${id} identity digest ${digest} != manifest ${entry.digest}`);
  else if (!selfTest) console.log(`ok   ${id} identity digest`);
}

// 3b. The canonical bytes a spec-hash vector records are the ones the
//     minting rule actually produces (§4.5 step 2, §9.4). Recording the
//     intermediate is what lets a diverging implementation see WHERE it
//     diverged rather than only that it did.
for (const [id, bytes] of Object.entries(canonicalPayloads())) {
  const entry = manifest.vectors.find((v) => v.id === id);
  if (!entry) fail(`${id} is not enumerated by the manifest`);
  else if (entry.canonicalPayload !== bytes)
    fail(`${id} canonical bytes\n  manifest: ${entry.canonicalPayload}\n  minted  : ${bytes}`);
  else if (!selfTest) console.log(`ok   ${id} canonical bytes`);
}

// 3c. The property the whole family exists for, asserted rather than
//     left to be inferred from two equal digests (§4.2 rule 3).
if (canonicalSpecPayload(canonicalForm) !== canonicalSpecPayload(permutedForm))
  fail("one specification, two authoring orders, two sets of canonical bytes — §4.5 is not being applied");
else if (!selfTest) console.log("ok   permuted authoring order mints one identity");

// 3d. A stateful entry is the one this script emits, whole (§9.1.1, §9.1.2).
const statefulDivergences = (indexText) =>
  statefulVectors.filter((v) => !indexText.includes(`    {\n${statefulEntry(v)}\n    }`)).map((v) => v.id);
const indexText = readFileSync(join(here, "manifest.json"), "utf8");
for (const id of statefulDivergences(indexText)) fail(`${id}: the index does not hold the entry this emitter writes for it`);
for (const vector of manifest.vectors)
  if (vector.kind.startsWith("stateful-") && !statefulVectors.some((v) => v.id === vector.id))
    fail(`${vector.id} is a ${vector.kind} vector this emitter does not write`);

// 4. No emitter may claim to have emitted a reject or accept vector.
for (const vector of manifest.vectors) {
  if ((vector.kind === "reject" || vector.kind === "accept") && emitted[vector.file] !== undefined)
    fail(`${vector.id} is a ${vector.kind} vector and MUST NOT be emitted (§9.6)`);
}

// 5. Self-test: a conformance script is exactly the kind of code that
//    passes by doing nothing, so prove it goes red (§9.3).
if (selfTest) {
  const probes = [
    ["a mutated byte in a committed document", () => readFileSync(join(here, "fit-outcome/outcome.json"), "utf8").replace("approved", "retired") === emitted["fit-outcome/outcome.json"]],
    ["record members sorted instead of declaration-ordered", () => rec([["b", "1"], ["a", "2"]]) === rec([["a", "2"], ["b", "1"]])],
    ["map members left unsorted", () => map({ b: 1, a: 2 }, real) === '{"b":1,"a":2}'],
    ["a 64-bit integer emitted without its sign prefix", () => i64(7) === '"7"'],
    ["an unregistered refusal class silently encoded", () => { try { refusal({ class: "notAClass" }); return true; } catch { return false; } }],
    ["a non-finite real reaching the wire", () => { try { real(Number.NaN); return true; } catch { return false; } }],
    // §5.4, §5.7.1.
    ["a provider's refusal whose reason is free text", () => { try { refusal({ class: "providerRefused", reason: "Out of range", detail: "d" }); return true; } catch { return false; } }],
    ["a refused outcome with no refusal", () => { try { fitOutcome({ ...refusedOutcome, refusal: null }); return true; } catch { return false; } }],
    ["a refusal on an outcome that is not refused", () => { try { fitOutcome({ ...refusedOutcome, status: "failed" }); return true; } catch { return false; } }],
    ["a refused outcome carrying a non-providerRefused refusal", () => { try { fitOutcome({ ...refusedOutcome, refusal: { class: "storageFailure", reason: "disk full" } }); return true; } catch { return false; } }],
    ["an outcome that is not refused written with a refusal member", () => fitOutcome(outcome).includes('"refusal"')],
    // §4.5. Each of these is a plausible way to get minting wrong, and
    // every one of them produces a corpus that still looks green if the
    // rule is only ever exercised through its own implementation.
    ["a payload hashed as rendered instead of canonicalised", () => mintSpecHash(permutedForm) === address(permutedForm)],
    ["objects left unsorted when minting", () => canonicalSpecPayload('{"b":1,"a":2}') === '{"b":1,"a":2}'],
    ["an array sorted when minting — an array's order is data", () => canonicalSpecPayload('{"t":["b","a"]}') === '{"t":["a","b"]}'],
    ["negative zero minted as -0 rather than 0", () => canonicalSpecPayload('{"z":-0}') === '{"z":-0}'],
    ["keys ordered by code point rather than code unit", () => canonicalSpecPayload('{"�":1,"\u{10000}":2}') !== '{"\u{10000}":2,"�":1}'],
    ["a number outside binary64 minted rather than refused", () => { try { mintSpecHash('{"n":9007199254740993}'); return true; } catch { return false; } }],
    ["+2^53 minted rather than refused", () => { try { mintSpecHash('{"n":9007199254740992}'); return true; } catch { return false; } }],
    ["-2^53 minted rather than refused", () => { try { mintSpecHash('{"n":-9007199254740992}'); return true; } catch { return false; } }],
    ["9007199254740993.0 minted rather than refused", () => { try { mintSpecHash('{"n":9007199254740993.0}'); return true; } catch { return false; } }],
    ["nesting deeper than 64 levels minted rather than refused", () => { try { mintSpecHash("[".repeat(65) + "0" + "]".repeat(65)); return true; } catch { return false; } }],
    // §9.1.1.
    ["a stateful vector the index does not hold", () => statefulVectors.some((v) => !statefulDivergences(indexText.replace(statefulEntry(v), "")).includes(v.id))],
    ["a stateful-reject entry whose stated state was edited", () => statefulDivergences(indexText.replace('"state": [ "registry-query/page.json" ]', '"state": [ "registry-query/page-last.json" ]')).length === 0],
    ["a stateful-accept entry whose key was edited", () => statefulDivergences(indexText.replace('"key": "fit-outcome/composite-key.json"', '"key": "fit-outcome/composite-key-rows-unknown.json"')).length === 0],
    // §4.3. The two sides that may not know a count give two keys, or the vectors would show nothing.
    ["an unknown row count keyed as the known one", () => compositeKeyHash(rowsUnknownKey) === compositeKeyHash(primaryKey)],
    // §5.8, §5.9, §7.10.
    ["the whole model's scope written as an empty string rather than omitted", () => quantity({ name: "n", scope: "", value: { kind: "scalar", value: 1 } }).includes('"scope"')],
    ["an inverted interval encoded", () => { try { quantityValue({ kind: "interval", low: 2, high: 1 }); return true; } catch { return false; } }],
    ["a distribution with no buckets encoded", () => { try { quantityValue({ kind: "distribution", buckets: {} }); return true; } catch { return false; } }],
    ["an unregistered verdict silently encoded", () => { try { verdict({ kind: "inconclusive" }); return true; } catch { return false; } }],
    ["an unevaluated row carrying a margin", () => { try { scoreRow({ ...card.rows[0], verdict: { kind: "unevaluated", reason: "r" } }); return true; } catch { return false; } }],
    ["a row's quantity of the whole model written with an empty scope rather than omitted", () => quantityRef({ name: "n", scope: "" }).includes('"scope"')],
    ["a row that names no quantity written with a quantity member", () => scoreRow(card.rows[0]).includes('"quantity"')],
    ["a quantity that cites no routine written with a routine member", () => quantity(snapshot.quantities[0]).includes('"routine"')],
    ["a row that cites no routine written with an empty list rather than omitted", () => scoreRow({ ...card.rows[0], routines: [] }).includes('"routines"')],
    ["a cited routine with no version encoded", () => { try { routineRef(decomposition("")); return true; } catch { return false; } }],
    // §4.1. Each is an encoder and the refusal it owes: a throw for any other
    // reason would leave the form unasked about.
    ...[
      ["hash", () => contentRef({ ...panelRef.contentRef, hash: sha256Hex("d") })],
      ["specHash", () => fitSubmission({ ...submission, specHash: "" })],
      ["specHash", () => compositeKey({ ...primaryKey, specHash: sha256Hex("d") })],
      ["contentHash", () => artifactRef({ ...outcome.artifactRef, contentHash: sha256Hex("d").toUpperCase() })],
      ["specHashes", () => registryQuery({ ...queryAny, specHashes: [sha256Hex("d")] })],
      ["artifactKeyHash", () => scoreRequest({ ...score, artifactKeyHash: "sha512:" + sha256Hex("d") })],
    ].map(([member, encode]) => [
      `a ${member} that is not a content address encoded`,
      () => { try { encode(); return true; } catch (error) { return !error.message.startsWith(`${member} '`); } },
    ]),
    ["a cited routine whose definition hash names no algorithm encoded", () => { try { routineRef({ ...decomposition("1"), definitionHash: sha256Hex("d") }); return true; } catch { return false; } }],
    ["one routine name and version cited twice by a row", () => { try { routineRefs([decomposition("1"), { ...decomposition("1"), definitionHash: address("d") }]); return true; } catch { return false; } }],
  ];

  for (const [name, tripped] of probes) {
    if (tripped()) fail(`self-test: the emitter did NOT reject "${name}"`);
    else console.log(`ok   self-test rejects ${name}`);
  }
}

if (failures > 0) {
  console.error(`\n${failures} divergence(s) between an independent emitter and the corpus — that is a specification bug.`);
  process.exit(1);
} else if (checked === 0) {
  console.error("no documents were checked");
  process.exit(1);
} else {
  console.log(`\n${checked} documents reproduced byte-identically by an independent emitter.`);
}
