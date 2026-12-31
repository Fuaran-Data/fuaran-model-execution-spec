// SPDX-License-Identifier: Apache-2.0
//
// The corpus's index, schema and rule checker — the layer beneath
// emit.mjs's byte comparison (§9.7). Zero dependencies.
//
//   node validate.mjs            # check the corpus
//   node validate.mjs --self-test  # prove each check goes red
//
// It answers eight questions the byte comparison cannot:
//
//   1. Index integrity — does every file on disk appear in the manifest,
//      does every manifest entry point at a file that exists, and does
//      every recorded digest match the bytes? (An orphan fixture is a
//      vector nobody runs; a stale digest is an index that lies.)
//   2. Partition integrity — are the profiles cumulative, do the families
//      a profile names exist, and does every vector declare a family and
//      a profile that are registered?
//   3. Structure — does every non-reject document validate against the
//      envelope schema and its kind's body schema?
//   4. Rejection — does every `reject` vector actually FAIL, by the means
//      its `detect` field claims (schema or rule)? A reject vector that
//      quietly validates is the worst entry in a corpus: it reports a
//      check that is not happening.
//   5. Rules — the things §5 requires that no schema can express.
//   6. Coverage — does every reject class the specification names have a
//      §7.9 row and a vector of the kind that can certify it, and does
//      every such vector name a §7.9 row? Does §5.7.3 say of every refusal
//      class what it is decided against, and is each one decided against
//      executor state one a §7.9 class emits? Does every member the schema
//      types as a content address have a reject vector for its form (§4.1)?
//   7. State — is every `stateful-reject` request refused for the state its
//      vector lists, under that class alone, and for nothing in the request
//      itself (§9.1.1)?
//   8. Keys — is every `stateful-accept` submission one its state accepts,
//      registered under the key §4.3 gives, and carrying a ref that would
//      have given another (§9.1.2)?
//
// The JSON Schema support here is a deliberately small SUBSET (see
// `SUPPORTED` below), and the script REFUSES a schema using a keyword it
// does not implement rather than silently ignoring it — an unimplemented
// keyword is exactly the failure that makes a validator look green.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const readDocument = (file) => JSON.parse(readFileSync(join(here, file), "utf8"));
const manifest = readDocument("manifest.json");

const selfTest = process.argv.includes("--self-test");

let failures = 0;
let checks = 0;
const fail = (message) => {
  failures += 1;
  console.error(`FAIL ${message}`);
};
const pass = (message) => {
  checks += 1;
  console.log(`ok   ${message}`);
};

// ── a deliberately small JSON Schema subset ──────────────────────────

const SUPPORTED = new Set([
  "$schema",
  "$ref",
  "$comment",
  "$defs",
  "title",
  "type",
  "const",
  "enum",
  "pattern",
  "minLength",
  "minimum",
  "maximum",
  "minItems",
  "items",
  "properties",
  "required",
  "additionalProperties",
  "oneOf",
]);

const schemaCache = new Map();

function loadSchema(path) {
  const absolute = resolve(path);
  if (!schemaCache.has(absolute)) schemaCache.set(absolute, JSON.parse(readFileSync(absolute, "utf8")));
  return schemaCache.get(absolute);
}

/** Assert the schema set uses no keyword this validator does not implement. */
function auditKeywords(node, path, file) {
  if (Array.isArray(node)) {
    node.forEach((item, i) => auditKeywords(item, `${path}[${i}]`, file));
    return;
  }
  if (node === null || typeof node !== "object") return;

  for (const key of Object.keys(node)) {
    // Below `properties` and `$defs`, keys are names, not keywords.
    if (path.endsWith("/properties") || path.endsWith("/$defs")) {
      auditKeywords(node[key], `${path}/${key}`, file);
      continue;
    }
    if (!SUPPORTED.has(key)) {
      fail(`schema ${file} uses unimplemented keyword '${key}' at ${path} — implement it or drop it`);
      continue;
    }
    auditKeywords(node[key], `${path}/${key}`, file);
  }
}

/** Resolve `file#/pointer` / `#/pointer` against the schema's own location. */
function deref(ref, baseFile) {
  const [filePart, pointer] = ref.split("#");
  const file = filePart ? resolve(dirname(baseFile), filePart) : baseFile;
  let node = loadSchema(file);

  if (pointer) {
    for (const segment of pointer.split("/").slice(1)) {
      node = node[segment.replace(/~1/g, "/").replace(/~0/g, "~")];
      if (node === undefined) throw new Error(`unresolvable $ref '${ref}' from ${baseFile}`);
    }
  }

  return { schema: node, file };
}

const typeOf = (value) =>
  value === null
    ? "null"
    : Array.isArray(value)
      ? "array"
      : Number.isInteger(value)
        ? "integer"
        : typeof value === "number"
          ? "number"
          : typeof value;

/** Returns a list of violation strings; empty means valid. */
function validate(value, schema, file, at = "") {
  if (schema.$ref) {
    const target = deref(schema.$ref, file);
    return validate(value, target.schema, target.file, at);
  }

  const bad = [];
  const kind = typeOf(value);

  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = types.some((t) => t === kind || (t === "number" && kind === "integer"));
    if (!ok) bad.push(`${at || "/"}: expected ${types.join("|")}, got ${kind}`);
  }
  if ("const" in schema && JSON.stringify(value) !== JSON.stringify(schema.const))
    bad.push(`${at || "/"}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value)))
    bad.push(`${at || "/"}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  if (schema.pattern && typeof value === "string" && !new RegExp(schema.pattern, "u").test(value))
    bad.push(`${at || "/"}: ${JSON.stringify(value)} does not match ${schema.pattern}`);
  if (schema.minLength !== undefined && typeof value === "string" && value.length < schema.minLength)
    bad.push(`${at || "/"}: shorter than minLength ${schema.minLength}`);
  if (schema.minimum !== undefined && typeof value === "number" && value < schema.minimum)
    bad.push(`${at || "/"}: ${value} < minimum ${schema.minimum}`);
  if (schema.maximum !== undefined && typeof value === "number" && value > schema.maximum)
    bad.push(`${at || "/"}: ${value} > maximum ${schema.maximum}`);
  if (schema.minItems !== undefined && Array.isArray(value) && value.length < schema.minItems)
    bad.push(`${at || "/"}: ${value.length} items < minItems ${schema.minItems}`);

  if (schema.items && Array.isArray(value))
    value.forEach((item, i) => bad.push(...validate(item, schema.items, file, `${at}[${i}]`)));

  if (kind === "object") {
    for (const key of schema.required ?? [])
      if (!(key in value)) bad.push(`${at || "/"}: missing required member '${key}'`);

    for (const [key, member] of Object.entries(value)) {
      const property = schema.properties?.[key];
      if (property) bad.push(...validate(member, property, file, `${at}.${key}`));
      else if (schema.additionalProperties === false)
        bad.push(`${at || "/"}: unexpected member '${key}'`);
      else if (typeof schema.additionalProperties === "object")
        bad.push(...validate(member, schema.additionalProperties, file, `${at}.${key}`));
    }
  }

  if (schema.oneOf) {
    const matches = schema.oneOf.filter((s) => validate(value, s, file, at).length === 0).length;
    if (matches !== 1) bad.push(`${at || "/"}: matched ${matches} of ${schema.oneOf.length} oneOf branches`);
  }

  return bad;
}

// ── the corpus ───────────────────────────────────────────────────────

const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");
const schemaPath = (kind) => resolve(here, manifest.schemas[kind]);

// ── the minting canonicalisation, derived a second time (§4.5) ───────
//
// Deliberately a DIFFERENT construction from emit.mjs's: rebuild the
// parsed value with every object's members in ordinal key order, then let
// the host's own JSON serialiser apply §3.1 rules 1, 6, 9 and 10 — which
// are exactly ECMAScript's, and which is why §3.1 rule 9 cites them.
// emit.mjs writes those bytes itself. Two implementations agreeing is
// evidence about the rule; one implementation agreeing with itself is a
// tautology.

const REGISTERED_SPEC_HASH_ALGORITHM = "canonical-json-sha256-v1";

const sortedDeep = (value) => {
  if (Array.isArray(value)) return value.map(sortedDeep); // order is data (§4.5)
  if (value === null || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = sortedDeep(value[key]);
  return out;
};

const canonicalSpecPayload = (rendered) => JSON.stringify(sortedDeep(JSON.parse(rendered)));
const mintSpecHash = (rendered) =>
  "sha256:" + sha256Hex(Buffer.from(canonicalSpecPayload(rendered), "utf8"));

// `compute-pipeline-sha256-v1` (§7.4) is defined by the Compute pipeline
// wire specification and certified against its corpus. Every payload this
// corpus carries under it is one of that corpus's canonical documents,
// imported byte for byte, so here the rule is the digest of the payload's
// bytes and the intermediate is the payload. This script does not encode
// a pipeline, and does not need to.
const PIPELINE_HASH_ALGORITHM = "compute-pipeline-sha256-v1";
const mintPipelineHash = (canonicalDocument) =>
  "sha256:" + sha256Hex(Buffer.from(canonicalDocument, "utf8"));

/** Each registered minting rule as this corpus can re-derive it: the
 *  intermediate bytes of a payload, and the hash minted from them. */
const MINTING_RULES = {
  [REGISTERED_SPEC_HASH_ALGORITHM]: { canonical: canonicalSpecPayload, mint: mintSpecHash },
  [PIPELINE_HASH_ALGORITHM]: { canonical: (payload) => payload, mint: mintPipelineHash },
};

const filesOnDisk = () => {
  const out = [];
  for (const entry of readdirSync(here)) {
    if (!statSync(join(here, entry)).isDirectory()) continue;
    for (const file of readdirSync(join(here, entry))) out.push(`${entry}/${file}`);
  }
  return out.sort();
};

// 0. Every schema uses only implemented keywords.
for (const file of readdirSync(resolve(here, "../schemas/v1"))) {
  const path = resolve(here, "../schemas/v1", file);
  auditKeywords(loadSchema(path), "", file);
}
pass("every schema uses only keywords this validator implements");

// 1. Index integrity.
const disk = filesOnDisk();
const enumerated = new Set(manifest.vectors.map((v) => v.file));

for (const file of disk)
  if (!enumerated.has(file)) fail(`${file} exists on disk but is not enumerated by the manifest`);
for (const vector of manifest.vectors) {
  let bytes;
  try {
    bytes = readFileSync(join(here, vector.file));
  } catch {
    fail(`${vector.id} points at ${vector.file}, which does not exist`);
    continue;
  }
  if (sha256Hex(bytes) !== vector.sha256) fail(`${vector.id}: sha256 ${sha256Hex(bytes)} != manifest`);
  if (/\s$/.test(bytes.toString("utf8"))) fail(`${vector.id}: trailing whitespace — the file's bytes ARE the document`);
}
pass(`index integrity: ${manifest.vectors.length} vectors, ${disk.length} files, digests match`);

// 2. Partition integrity.
const families = new Set(manifest.families);
const profileNames = ["observer", "submitter", "executor"];
for (let i = 1; i < profileNames.length; i += 1) {
  const narrower = new Set(manifest.profiles[profileNames[i - 1]]);
  const wider = new Set(manifest.profiles[profileNames[i]]);
  for (const family of narrower)
    if (!wider.has(family))
      fail(`profile '${profileNames[i]}' does not include '${family}' from '${profileNames[i - 1]}' — profiles are cumulative`);
}
for (const [profile, list] of Object.entries(manifest.profiles))
  for (const family of list)
    if (!families.has(family)) fail(`profile '${profile}' names unregistered family '${family}'`);
for (const vector of manifest.vectors) {
  if (!families.has(vector.family)) fail(`${vector.id} declares unregistered family '${vector.family}'`);
  if (!manifest.profiles[vector.profile]) fail(`${vector.id} declares unknown profile '${vector.profile}'`);
  if (!vector.file.startsWith(`${vector.family}/`))
    fail(`${vector.id} declares family '${vector.family}' but lives at ${vector.file}`);
  if (!["round-trip", "hash", "reject", "accept", "stateful-reject", "stateful-accept"].includes(vector.kind))
    fail(`${vector.id} declares unknown vector kind '${vector.kind}'`);
  if (vector.kind === "reject" && !["schema", "rule"].includes(vector.detect))
    fail(`${vector.id} is a reject vector with no usable 'detect' field`);
  if (vector.kind === "accept" && !vector.interpretation)
    fail(`${vector.id} is an accept vector with no 'interpretation'`);
}
for (const family of manifest.reservedFamilies ?? [])
  if (families.has(family)) fail(`'${family}' is both registered and reserved`);
pass("partition integrity: profiles cumulative, families and kinds registered, vectors correctly located");

// 2b. The minting family's intermediate and digest, re-derived (§4.5, §9.4).
//     A vector that records canonical bytes is claiming a specific
//     intermediate, and a claim nothing recomputes is decoration.
let mintingVectors = 0;
const mintedUnder = {};
for (const vector of manifest.vectors) {
  if (vector.canonicalPayload === undefined) continue;
  mintingVectors += 1;
  const document = readDocument(vector.file);
  const algorithm = document.body.specHashAlgorithm;
  const rule = MINTING_RULES[algorithm];
  if (!rule) {
    fail(`${vector.id} records canonical bytes under '${algorithm}', a rule §7.4 does not register`);
    continue;
  }
  mintedUnder[algorithm] = (mintedUnder[algorithm] ?? 0) + 1;
  const canonical = rule.canonical(document.body.specPayload);
  if (canonical !== vector.canonicalPayload)
    fail(`${vector.id} canonical bytes\n  manifest: ${vector.canonicalPayload}\n  derived : ${canonical}`);
  const minted = "sha256:" + sha256Hex(Buffer.from(canonical, "utf8"));
  if (minted !== vector.digest) fail(`${vector.id} digest ${vector.digest} != minting ${minted}`);
  if (minted !== document.body.specHash)
    fail(`${vector.id}: the document's own specHash ${document.body.specHash} != minting ${minted}`);
}
if (mintingVectors === 0)
  fail("no vector records canonical bytes — the minting rule of §4.5 is enumerated but unexercised");
for (const algorithm of Object.keys(MINTING_RULES))
  if (!mintedUnder[algorithm]) fail(`'${algorithm}' is registered (§7.4) and no vector is minted under it`);
pass(
  `minting: ${mintingVectors} vectors' canonical bytes and digests re-derived independently of the emitter (` +
    Object.entries(mintedUnder)
      .map(([algorithm, n]) => `${n} under ${algorithm}`)
      .join(", ") +
    ")",
);

// 2c. The specification and the corpus name the same reject classes. A
//     class with no vector is one a host can refuse under another name, or
//     not at all, and still pass; a vector naming no row tests a class
//     nobody can certify against; and a class the prose names and §7.9 does
//     not tabulate is one nothing here would ever ask about.

/** The vintage a request pins: a submission's, a score request's input, or
 *  the request itself. */
const pinOf = (body) => body.vintage ?? body.input ?? body;

const resolutionOf = (pin, held) =>
  held.resolvedVintage.map((r) => r.ref).find((r) => r.datasetId === pin.datasetId && r.version === pin.version);

/** §5.2 — two content refs match when their format and hash are equal and
 *  no row count both state differs: `null` contradicts nothing. */
const contentRefsMatch = (a, b) =>
  a.format === b.format && a.hash === b.hash && (a.rowCount === null || b.rowCount === null || a.rowCount === b.rowCount);

const unresolved = (body, held) => resolutionOf(pinOf(body), held) === undefined;

/** §5.5 — two queries are the same when nothing but `page` differs. Both
 *  documents are canonical, and `page` holds today only the two members
 *  that are free to differ. */
const sameQuery = ({ page: _, ...a }, { page: __, ...b }) => JSON.stringify(a) === JSON.stringify(b);

/** The refusals decided against executor state (§7.9, §9.1.1), each with
 *  the requests it refuses, the documents of that state it reads, those it
 *  may read as well, and the rule it applies to them: true when the state
 *  condemns the request. What
 *  a refusal states depends on its class, so a stated refusal is read by
 *  its class and every other document by its kind. A rule over a state
 *  that lacks a document it reads decides nothing. */
const STATE_RULES = {
  // §5.2 — a carried content ref matches the executor's own resolution.
  "vintage-content-ref-mismatch": {
    requests: ["vintageRef", "fitSubmission", "scoreRequest"],
    reads: ["resolvedVintage"],
    condemns: (body, held) => {
      const pin = pinOf(body);
      const own = resolutionOf(pin, held);
      return pin.contentRef !== null && own !== undefined && !contentRefsMatch(pin.contentRef, own.contentRef);
    },
  },
  // §5.2 — a pinned vintage is one the executor resolves.
  "vintage-not-found": {
    requests: ["vintageRef", "fitSubmission"],
    reads: ["resolvedVintage"],
    condemns: unresolved,
  },
  // §5.5 — a cursor is one the executor issued, for this query where the
  // state says which it was issued for.
  "query-cursor-invalid": {
    requests: ["registryQuery"],
    reads: ["outcomePage"],
    mayRead: ["registryQuery"],
    condemns: (query, held) => {
      const { cursor } = query.page;
      if (cursor === null) return false;
      if (!held.outcomePage.some((p) => p.nextCursor === cursor)) return true;
      const issuedFor = (held.registryQuery ?? []).filter((q) => q.page.cursor === cursor);
      return issuedFor.length > 0 && !issuedFor.some((q) => sameQuery(q, query));
    },
  },
  // §5.3 — a gate's unit is the one the provider reports, absent counting as a value.
  "submission-gate-unit-mismatch": {
    requests: ["fitSubmission"],
    reads: ["resolvedVintage", "unknownProvider", "fitOutcome"],
    condemns: (submission, held) =>
      held.fitOutcome
        .filter((o) => o.compositeKey.providerId === submission.providerKind)
        .some((o) => submission.gates.some((g) => g.name in o.diagnostics && g.unit !== o.diagnosticUnits?.[g.name])),
  },
  // §5.3 — a provider kind is one the executor composes.
  "submission-provider-unknown": {
    requests: ["fitSubmission"],
    reads: ["resolvedVintage", "unknownProvider"],
    condemns: (submission, held) => !held.unknownProvider.some((r) => r.known.includes(submission.providerKind)),
  },
  // §5.3 — the quota covers the work, which a spent one never does.
  "submission-budget-spent": {
    requests: ["fitSubmission"],
    reads: ["resolvedVintage", "unknownProvider", "budgetDenied"],
    condemns: (_, held) => held.budgetDenied.some((r) => r.spent >= r.quota),
  },
  // §5.6 — a scored artifact is a registered outcome's.
  "score-artifact-not-found": {
    requests: ["scoreRequest"],
    reads: ["resolvedVintage", "outcomePage"],
    condemns: (score, held) =>
      !held.outcomePage.some((p) => p.outcomes.some((o) => o.compositeKeyHash === score.artifactKeyHash)),
  },
  // §5.6 — a scored input is one the executor resolves.
  "score-input-unavailable": {
    requests: ["scoreRequest"],
    reads: ["resolvedVintage", "outcomePage"],
    condemns: unresolved,
  },
  // §5.6 — an executor that does not score refuses every score request.
  "score-surface-unavailable": {
    requests: ["scoreRequest"],
    reads: ["resolvedVintage", "outcomePage", "substrateUnavailable"],
    condemns: (_, held) => held.substrateUnavailable.some((r) => r.surface === "scoring"),
  },
};

const SPECIFICATION = readFileSync(join(here, "../MODEL_EXECUTION_WIRE.md"), "utf8");

/** §7.9's rows: class → the last cell, the §5.7 refusal it is emitted as.
 *  Empty when the section or its tables cannot be found. */
function rejectClassRows(specText) {
  const section = /^### 7\.9 [^\n]*\n([\s\S]*?)^### /m.exec(specText);
  return new Map([...(section?.[1] ?? "").matchAll(/^\| `([a-z0-9-]+)` \|.*\| ([^|]*) \|$/gm)].map((m) => [m[1], m[2]]));
}

function rejectClassCoverage(specText, vectors) {
  const rows = rejectClassRows(specText);
  if (rows.size === 0) return ["§7.9 tabulates no reject class"];

  const kindOf = (c) => (STATE_RULES[c] ? "stateful-reject" : "reject");
  const refusing = vectors.filter((v) => v.kind === "reject" || v.kind === "stateful-reject");
  const exercised = new Set(refusing.filter((v) => v.kind === kindOf(v.reject)).map((v) => v.reject));

  // A class named anywhere in the text: an identifier opening with a word a
  // row opens with, that is not the name of a fixture family.
  const subjects = new Set([...rows.keys()].map((c) => c.split("-")[0]));
  const named = new Set(
    [...specText.matchAll(/`([a-z]+)((?:-[a-z0-9]+)+)`/g)]
      .filter((m) => subjects.has(m[1]) && !families.has(m[1] + m[2]))
      .map((m) => m[1] + m[2]),
  );

  return [
    ...[...named].filter((c) => !rows.has(c)).map((c) => `the text names class '${c}' and §7.9 has no row for it`),
    ...[...rows.keys()].filter((c) => !exercised.has(c)).map((c) => `§7.9 class '${c}' has no ${kindOf(c)} vector`),
    ...refusing
      .filter((v) => v.kind !== kindOf(v.reject))
      .map((v) => `${v.id}: class '${v.reject}' is certified by a ${kindOf(v.reject)} vector, not a ${v.kind} one`),
    ...refusing.filter((v) => !rows.has(v.reject)).map((v) => `${v.id}: reject class '${v.reject}' has no §7.9 row`),
    ...refusing
      .filter((v) => v.kind === "stateful-reject" && rows.has(v.reject) && rows.get(v.reject) !== `\`${v.refusal}\``)
      .map((v) => `${v.id}: states refusal '${v.refusal}', and §7.9 emits ${rows.get(v.reject)}`),
  ];
}
const uncovered = rejectClassCoverage(SPECIFICATION, manifest.vectors);
uncovered.forEach(fail);
if (uncovered.length === 0) pass("reject classes: every class the text names has a §7.9 row and a vector, and every refused vector a row");

// 2d. Every refusal class is placed (§5.7.3): what it is decided against is
//     stated once, and one decided against executor state is one a §7.9
//     class emits. Without this a refusal nothing asks for looks exactly
//     like one that somebody decided could not be asked for.
function refusalPlacement(specText) {
  const cells = (heading) =>
    [...(new RegExp(`^#### ${heading} [^\\n]*\\n([\\s\\S]*?)^###`, "m").exec(specText)?.[1] ?? "").matchAll(/^\| `([A-Za-z]+)` \| ([^|]*) \|/gm)];
  const vocabulary = cells("5\\.7\\.1").map((m) => m[1]);
  const placed = cells("5\\.7\\.3");
  if (vocabulary.length === 0 || placed.length === 0) return ["§5.7.1 or §5.7.3 tabulates no refusal class"];

  const names = placed.map((m) => m[1]);
  const byState = new Set(placed.filter((m) => m[2].includes("executor state")).map((m) => m[1]));
  const rows = rejectClassRows(specText);
  const emitted = new Set(Object.keys(STATE_RULES).map((c) => rows.get(c)?.replaceAll("`", "")));
  return [
    ...vocabulary.filter((c) => !names.includes(c)).map((c) => `§5.7.3 does not say what '${c}' is decided against`),
    ...names.filter((c, i) => !vocabulary.includes(c) || names.indexOf(c) !== i).map((c) => `§5.7.3 places '${c}', which §5.7.1 does not list once`),
    ...[...byState].filter((c) => !emitted.has(c)).map((c) => `§5.7.3 decides '${c}' against executor state and no class of §7.9 decided against it emits it`),
    ...[...emitted].filter((c) => !byState.has(c)).map((c) => `§7.9 emits '${c}' for executor state and §5.7.3 does not decide it against that`),
  ];
}
const misplaced = refusalPlacement(SPECIFICATION);
misplaced.forEach(fail);
if (misplaced.length === 0) pass("refusal classes: §5.7.3 says what each is decided against, and each decided against executor state is one §7.9 asks for");

/** The documents a vector's state lists, by what each states, and what is
 *  wrong with the list for a `reader` of all of `reads` and any of `mayRead`. */
function heldBy(vector, reader, { reads, mayRead = [] }, vectors, read) {
  const held = {};
  if (!Array.isArray(vector.state) || vector.state.length === 0) return { held, bad: ["states no executor state"] };
  const bad = [];
  for (const file of vector.state) {
    const stated = vectors.find((v) => v.file === file);
    if (!stated || !["round-trip", "hash"].includes(stated.kind)) {
      bad.push(`state '${file}' is not a round-trip or hash vector of this corpus`);
      continue;
    }
    const { kind, body } = read(file);
    const states = kind === "refusal" ? body.class : kind;
    const readable = [...reads, ...mayRead];
    if (!readable.includes(states)) bad.push(`state '${file}' is a '${states}'; '${reader}' reads '${readable.join("', '")}'`);
    else (held[states] ??= []).push(body);
  }
  for (const states of reads) if (!held[states]) bad.push(`states no '${states}', which '${reader}' reads`);
  return { held, bad };
}

/** The classes a state refuses a request under. */
const condemnedBy = (request, held) =>
  Object.entries(STATE_RULES)
    .filter(([, r]) => r.requests.includes(request.kind) && r.reads.every((states) => held[states]))
    .filter(([, r]) => r.condemns(request.body, held))
    .map(([c]) => c);

// 2e. A stateful-reject vector is refused for its state (§9.1.1). That its
//     request is sound on its own is section 3's to check, below, where it
//     is held to what every accepted document is held to.
function statefulViolations(vector, request, vectors, read) {
  const rule = STATE_RULES[vector.reject];
  if (!rule) return [`class '${vector.reject}' has no rule over executor state here`];
  if (!rule.requests.includes(request.kind)) return [`the request is a '${request.kind}'; '${vector.reject}' refuses a '${rule.requests.join("' or '")}'`];
  const { held, bad } = heldBy(vector, vector.reject, rule, vectors, read);
  if (bad.length > 0) return bad;
  // Under its own class and no other: a request two classes condemn does
  // not show which of them the executor refused it for.
  const condemning = condemnedBy(request, held);
  return [
    ...(condemning.includes(vector.reject) ? [] : [`the stated state does not make '${vector.reject}' true of the request`]),
    ...condemning.filter((c) => c !== vector.reject).map((c) => `the stated state makes '${c}' true of the request as well`),
  ];
}
const stateful = manifest.vectors.filter((v) => v.kind === "stateful-reject");
const misstated = stateful.flatMap((v) =>
  statefulViolations(v, readDocument(v.file), manifest.vectors, readDocument).map((why) => `${v.id}: ${why}`),
);
misstated.forEach(fail);
if (misstated.length === 0) pass(`executor state: ${stateful.length} stateful-reject requests, each refused for the state its vector lists and under that class alone`);

// 2f. A stateful-accept vector names the key its state gives (§9.1.2).

/** §4.3 — the ref that enters a fit's key: the executor's own resolution,
 *  never the one the submission carried. */
const keyedRef = (carried, own) => own;

function keyViolations(vector, request, vectors, read, refOf = keyedRef) {
  if (request.kind !== "fitSubmission") return [`the request is a '${request.kind}'; only a 'fitSubmission' is given a key`];
  const { held, bad } = heldBy(vector, "stateful-accept", { reads: ["resolvedVintage", "unknownProvider"] }, vectors, read);
  const named = vectors.find((v) => v.file === vector.key);
  const key = named?.kind === "hash" ? read(vector.key) : undefined;
  if (key?.kind !== "compositeKey") bad.push(`key '${vector.key}' is not a hash vector of this corpus that is a 'compositeKey'`);
  if (bad.length > 0) return bad;

  const condemning = condemnedBy(request, held);
  if (condemning.length > 0) return condemning.map((c) => `the stated state makes '${c}' true of the request`);

  const { specHash, vintage: carried, seed, providerKind } = request.body;
  const own = resolutionOf(carried, held);
  const { providerId, providerVersion } = key.body;
  const keyed = (vintage) => canonicalCompositeKey({ specHash, vintage, seed, providerId, providerVersion });
  const expected = keyed(refOf(carried, own));
  return [
    ...(providerId === providerKind ? [] : [`the key names provider '${providerId}' and the submission asks for '${providerKind}'`]),
    ...("sha256:" + sha256Hex(Buffer.from(expected, "utf8")) === named.digest
      ? []
      : [`'${vector.key}' is not the key of this submission\n  named  : ${canonicalCompositeKey(key.body)}\n  derived: ${expected}`]),
    // A ref that is the resolution already is keyed alike by every reading of §4.3.
    ...(keyed(carried) === keyed(own) ? ["the ref the submission carries is the executor's own, so its key shows nothing"] : []),
  ];
}
const keyedVectors = manifest.vectors.filter((v) => v.kind === "stateful-accept");
const miskeyed = keyedVectors.flatMap((v) =>
  keyViolations(v, readDocument(v.file), manifest.vectors, readDocument).map((why) => `${v.id}: ${why}`),
);
miskeyed.forEach(fail);
if (keyedVectors.length === 0) fail("no vector asks for the key a fit is registered under — §4.3's rule for the vintage is unexercised");
else if (miskeyed.length === 0) pass(`fit keys: ${keyedVectors.length} stateful-accept submissions, each keyed by its executor's own resolution and not by the ref it carries`);

// 2g. A page reports each provider's diagnostics one way. A provider states
//     its units before it runs anything (§5.3), so a page that gives one of
//     its diagnostics two units, or a unit and none, describes no executor.
function unitConflicts(document) {
  if (document.kind !== "outcomePage") return [];
  const reported = new Map();
  return document.body.outcomes.flatMap((o) =>
    Object.keys(o.diagnostics).flatMap((name) => {
      const at = `${o.compositeKey.providerId} '${name}'`;
      const unit = o.diagnosticUnits?.[name] ?? "no unit";
      const first = reported.get(at) ?? unit;
      reported.set(at, first);
      return first === unit ? [] : [`${at} is in ${first} and in ${unit}`];
    }),
  );
}
const conflicting = manifest.vectors
  .filter((v) => ["round-trip", "hash"].includes(v.kind))
  .flatMap((v) => unitConflicts(readDocument(v.file)).map((why) => `${v.id}: ${why}`));
conflicting.forEach(fail);
if (conflicting.length === 0) pass("units: every page reports each provider's diagnostics one way");

// 3 + 4. Structure, and that rejects actually reject.
const REGISTERED_STATUSES = new Set(["registered", "accepted", "approved", "retired", "failed", "refused"]);
const REGISTERED_REFUSALS = new Set([
  "envelopeVersionMismatch",
  "unknownDocumentKind",
  "invalidSubmission",
  "invalidQuery",
  "unknownProvider",
  "budgetDenied",
  "gateFailed",
  "policyRefused",
  "scopeUnavailable",
  "forbidden",
  "notFound",
  "substrateUnavailable",
  "scoreRefused",
  "storageFailure",
  "unspecified",
  "gateUnitMismatch",
  "providerRefused",
]);

// §7 — the common lexical rule for an identifier.
const IDENTIFIER = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

// §3.5 / Appendix C — unit text. A second implementation of the unit
// grammar and its canonical form, written from the specification alone, so
// that a host's unit reader and this one agreeing on the corpus is evidence
// rather than a shared accident. It answers one question: is this text the
// canonical text of an admitted unit?
const UNIT_ATOMS = new Map([
  // [symbol, takes an SI prefix]
  ...["m", "g", "s", "A", "K", "mol", "cd", "rad", "sr", "Hz", "N", "Pa", "J", "W", "C", "V", "F", "Ohm", "S", "Wb", "T", "H", "lm", "lx", "Bq", "Gy", "Sv", "kat", "L", "t", "bar"].map((a) => [a, true]),
  ...["min", "h", "d", "wk", "a", "%", "[ppm]", "[ppb]", "[in_i]", "[ft_i]", "[yd_i]", "[mi_i]", "[lb_av]", "[oz_av]"].map((a) => [a, false]),
]);
const UNIT_ALIASES = new Map([["l", "L"]]);
// Longest first, so `da` is tried before `d`.
const UNIT_PREFIXES = ["da", "Y", "Z", "E", "P", "T", "G", "M", "k", "h", "d", "c", "m", "u", "n", "p", "f", "a", "z", "y"];
// Arbitrary units that share a currency's shape, and are not currencies.
const NOT_CURRENCIES = new Set(["[CFU]", "[PFU]", "[FFU]", "[BAU]", "[PNU]", "[FEU]", "[ELU]"]);

/** A token as an atom: [symbol, prefix, takes-a-prefix], or null. */
function unitAtom(token) {
  const whole = UNIT_ALIASES.get(token) ?? token;
  if (UNIT_ATOMS.has(whole)) return [whole, ""];
  if (/^\[[A-Z]{3}\]$/.test(token) && !NOT_CURRENCIES.has(token)) return [token, ""];
  for (const prefix of UNIT_PREFIXES) {
    if (!token.startsWith(prefix) || token.length === prefix.length) continue;
    const rest = UNIT_ALIASES.get(token.slice(prefix.length)) ?? token.slice(prefix.length);
    const metric = UNIT_ATOMS.has(rest) ? UNIT_ATOMS.get(rest) : /^\[[A-Z]{3}\]$/.test(rest) && !NOT_CURRENCIES.has(rest);
    if (metric) return [rest, prefix];
    if (UNIT_ATOMS.has(rest)) return null; // a prefix on an atom that takes none
  }
  return null;
}

/** Parse unit text to its factors (`symbol|prefix` -> exponent), or throw. */
function parseUnit(text) {
  let pos = 0;
  const factors = new Map();
  const add = (into, key, e) => into.set(key, (into.get(key) ?? 0) + e);

  const term = (closing) => {
    const acc = new Map();
    let sign = 1;
    if (text[pos] === "/") {
      sign = -1;
      pos += 1;
    }
    for (;;) {
      const part = component();
      for (const [k, e] of part) add(acc, k, sign * e);
      if (pos === text.length || text[pos] === closing) return acc;
      if (text[pos] === ".") sign = 1;
      else if (text[pos] === "/") sign = -1;
      else throw new Error(`unexpected '${text[pos]}' at ${pos}`);
      pos += 1;
    }
  };

  const component = () => {
    if (text[pos] === "(") {
      pos += 1;
      const inner = term(")");
      if (text[pos] !== ")") throw new Error(`unclosed '(' at ${pos}`);
      pos += 1;
      return inner;
    }
    if (/[0-9]/.test(text[pos] ?? "")) {
      const start = pos;
      while (/[0-9*^]/.test(text[pos] ?? "")) pos += 1;
      if (text.slice(start, pos) !== "1") throw new Error(`a numeric factor '${text.slice(start, pos)}' at ${start}`);
      return new Map();
    }
    const start = pos;
    while (pos < text.length) {
      if (text[pos] === "[") {
        const close = text.indexOf("]", pos);
        if (close < 0) throw new Error(`unclosed '[' at ${pos}`);
        pos = close + 1;
      } else if (/[A-Za-z%]/.test(text[pos])) pos += 1;
      else break;
    }
    const token = text.slice(start, pos);
    if (token === "") throw new Error(`expected a unit at ${pos}`);
    const atom = unitAtom(token);
    if (!atom) throw new Error(`'${token}' is not an admitted unit`);
    const expStart = pos;
    if (text[pos] === "+" || text[pos] === "-") pos += 1;
    const digitsStart = pos;
    while (/[0-9]/.test(text[pos] ?? "")) pos += 1;
    let e = 1;
    if (pos > expStart) {
      if (pos === digitsStart) throw new Error(`a sign with no exponent at ${expStart}`);
      e = Number(text.slice(expStart, pos));
      if (!Number.isSafeInteger(e) || Math.abs(e) > 2147483647) throw new Error(`exponent out of range at ${expStart}`);
    }
    return new Map(e === 0 ? [] : [[atom[0] + "|" + atom[1], e]]);
  };

  if (text.length === 0) throw new Error("empty");
  for (const [k, e] of term(undefined)) add(factors, k, e);
  if (pos !== text.length) throw new Error(`unexpected '${text[pos]}' at ${pos}`);
  return factors;
}

/** The one canonical text of a unit's factors (§3.5). */
function renderUnit(factors) {
  const ordered = [...factors]
    .filter(([, e]) => e !== 0)
    .map(([k, e]) => [...k.split("|"), e])
    .sort((a, b) => ordinal(a[0], b[0]) || ordinal(a[1], b[1]));
  const text = ([symbol, prefix, e]) => prefix + symbol + (Math.abs(e) === 1 ? "" : String(Math.abs(e)));
  const up = ordered.filter(([, , e]) => e > 0).map(text);
  const down = ordered.filter(([, , e]) => e < 0).map(text);
  return up.length === 0 && down.length === 0 ? "1" : up.join(".") + down.map((t) => "/" + t).join("");
}

const ordinal = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Why a text is not canonical unit text, or null when it is. */
function unitTextViolation(text) {
  let factors;
  try {
    factors = parseUnit(text);
  } catch (error) {
    return `'${text}' is not a unit: ${error.message}`;
  }
  const canonical = renderUnit(factors);
  return canonical === text ? null : `'${text}' is not canonical unit text; the unit is written '${canonical}'`;
}

/** Structural violations of a whole document: envelope, then body. */
function structuralViolations(document) {
  const envelopeSchema = schemaPath("envelope");
  const bad = validate(document, loadSchema(envelopeSchema), envelopeSchema);
  if (bad.length > 0) return bad;

  const bodySchema = manifest.schemas[document.kind] && schemaPath(document.kind);
  if (!bodySchema) return [`kind '${document.kind}' has no registered body schema`];
  return validate(document.body, loadSchema(bodySchema), bodySchema, ".body").map((v) => v);
}

/** Rule violations — the things §5 requires that no schema can express. */
function ruleViolations(document) {
  const bad = [];
  const body = document.body;

  // §4.3 — an outcome's stated identity must equal a recomputation.
  const checkOutcome = (outcome, at) => {
    const recomputed = "sha256:" + sha256Hex(Buffer.from(canonicalCompositeKey(outcome.compositeKey), "utf8"));
    if (outcome.compositeKeyHash !== recomputed)
      bad.push(`${at}: compositeKeyHash ${outcome.compositeKeyHash} != recomputation ${recomputed}`);
  };
  if (document.kind === "fitOutcome") checkOutcome(body, ".body");
  if (document.kind === "outcomePage") body.outcomes.forEach((o, i) => checkOutcome(o, `.body.outcomes[${i}]`));
  // §5.8, §5.9 — a snapshot and a scorecard name their fit by the same rule.
  if (document.kind === "outputSnapshot" || document.kind === "scorecard") checkOutcome(body, ".body");

  // §5.8 — a quantity's unit is canonical unit text, an interval's bounds are
  // in order, a distribution has a bucket, and one name in one scope is
  // reported once.
  if (document.kind === "outputSnapshot") {
    const seen = new Set();
    body.quantities.forEach((q, i) => {
      const at = `.body.quantities[${i}]`;
      if (q.unit !== undefined) {
        const why = unitTextViolation(q.unit);
        if (why) bad.push(`${at}.unit: ${why}`);
      }
      if (q.value.kind === "interval" && q.value.low > q.value.high)
        bad.push(`${at}: an interval's low ${q.value.low} is above its high ${q.value.high}`);
      if (q.value.kind === "distribution" && Object.keys(q.value.buckets).length === 0)
        bad.push(`${at}: a distribution with no buckets`);
      const key = JSON.stringify([q.name, q.scope ?? ""]);
      if (seen.has(key)) bad.push(`${at}: '${q.name}' is reported twice in scope '${q.scope ?? ""}'`);
      seen.add(key);
    });
  }

  // §5.9 — one row per criterion, a row not evaluated measured no distance,
  // the unit a row names for the quantity it read is canonical unit text, and
  // a row cites one definition of a routine's name and version.
  // Nothing here compares a verdict with its margin: the verdict is the
  // judging party's record, never recomputed (§6.3).
  if (document.kind === "scorecard") {
    const seen = new Set();
    body.rows.forEach((r, i) => {
      if (seen.has(r.criterionId)) bad.push(`.body.rows[${i}]: criterion '${r.criterionId}' has a second row`);
      seen.add(r.criterionId);
      if (r.verdict.kind === "unevaluated" && r.margin !== undefined)
        bad.push(`.body.rows[${i}]: an unevaluated row carries a margin`);
      if (r.quantity?.unit !== undefined) {
        const why = unitTextViolation(r.quantity.unit);
        if (why) bad.push(`.body.rows[${i}].quantity.unit: ${why}`);
      }
      const cited = new Set();
      (r.routines ?? []).forEach((routine, j) => {
        const key = JSON.stringify([routine.name, routine.version]);
        if (cited.has(key)) bad.push(`.body.rows[${i}].routines[${j}]: '${routine.name}' version '${routine.version}' is cited twice`);
        cited.add(key);
      });
    });
  }

  // §3.5 / §5.4 / §5.3's gate rule — a unit is canonical unit text, it names
  // a diagnostic the outcome carries, and a verdict is stated in its
  // diagnostic's unit (absent on both sides is agreement).
  const checkUnits = (outcome, at) => {
    const units = outcome.diagnosticUnits ?? {};
    for (const [name, unit] of Object.entries(units)) {
      const why = unitTextViolation(unit);
      if (why) bad.push(`${at}.diagnosticUnits.${name}: ${why}`);
      if (!(name in outcome.diagnostics)) bad.push(`${at}.diagnosticUnits.${name}: names a diagnostic the outcome does not carry`);
    }
    outcome.gateVerdicts.forEach((v, i) => {
      if (v.unit !== undefined) {
        const why = unitTextViolation(v.unit);
        if (why) bad.push(`${at}.gateVerdicts[${i}].unit: ${why}`);
      }
      if ((v.unit ?? null) !== (units[v.name] ?? null))
        bad.push(`${at}.gateVerdicts[${i}]: stated in ${v.unit ?? "no unit"}, its diagnostic in ${units[v.name] ?? "no unit"}`);
    });
  };
  if (document.kind === "fitOutcome") checkUnits(body, ".body");
  if (document.kind === "outcomePage") body.outcomes.forEach((o, i) => checkUnits(o, `.body.outcomes[${i}]`));

  const checkGateUnits = (submission, at) =>
    (submission.gates ?? []).forEach((g, i) => {
      const why = g.unit === undefined ? null : unitTextViolation(g.unit);
      if (why) bad.push(`${at}.gates[${i}].unit: ${why}`);
    });
  if (document.kind === "fitSubmission") checkGateUnits(body, ".body");
  if (document.kind === "fitSubmissionBatch")
    body.submissions.forEach((s, i) => checkGateUnits(s, `.body.submissions[${i}]`));

  // §5.3 — one gate per name. Two thresholds on one diagnostic would leave
  // an executor choosing which question the submitter asked.
  const checkGateNames = (submission, at) => {
    const seen = new Set();
    (submission.gates ?? []).forEach((g, i) => {
      if (seen.has(g.name)) bad.push(`${at}.gates[${i}]: gate '${g.name}' is declared twice`);
      seen.add(g.name);
    });
  };
  if (document.kind === "fitSubmission") checkGateNames(body, ".body");
  if (document.kind === "fitSubmissionBatch")
    body.submissions.forEach((s, i) => checkGateNames(s, `.body.submissions[${i}]`));

  // §4.2 rule 5 / §4.5 — a submission that NAMES the registered minting
  // rule must actually have minted under it. §4.2 rule 2 forbids every
  // party downstream from making this check, which is exactly why the
  // corpus is where it gets made.
  const checkMinting = (submission, at) => {
    const rule = MINTING_RULES[submission.specHashAlgorithm];
    if (!rule) return;
    let minted;
    try {
      minted = rule.mint(submission.specPayload);
    } catch {
      bad.push(`${at}: specPayload is outside '${submission.specHashAlgorithm}''s domain, so it cannot have minted this hash`);
      return;
    }
    if (submission.specHash !== minted)
      bad.push(`${at}: specHash ${submission.specHash} != the minting ${minted} of its own specPayload`);
  };
  if (document.kind === "fitSubmission") checkMinting(body, ".body");
  if (document.kind === "fitSubmissionBatch")
    body.submissions.forEach((s, i) => checkMinting(s, `.body.submissions[${i}]`));

  // §5.5 / §7.7 — a status filter names a registered status. The schema
  // enforces only the lexical rule, because §7.7 is open for addition.
  if (document.kind === "registryQuery")
    body.statuses.forEach((s, i) => {
      if (!REGISTERED_STATUSES.has(s)) bad.push(`.body.statuses[${i}]: status '${s}' is not registered (§7.7)`);
    });

  // §5.6 — predictions may not land in the dataset they came from.
  if (document.kind === "scoreRequest" && body.outputDatasetId === body.input.datasetId)
    bad.push(".body: outputDatasetId equals input.datasetId");

  // §5.3 — accepted and rejected partition the submitted indices exactly.
  if (document.kind === "submissionReceipt") {
    const indices = [...body.accepted, ...body.rejected].map((i) => i.index).sort((a, b) => a - b);
    const expected = [...Array(body.itemCount).keys()];
    if (JSON.stringify(indices) !== JSON.stringify(expected))
      bad.push(`.body: accepted+rejected indices ${JSON.stringify(indices)} do not partition 0..${body.itemCount - 1}`);
  }

  // §5.7.1 — a refusal a v1 emitter produces names a registered class, and a
  // provider's refusal states a reason a program can branch on. Checked
  // wherever a refusal rides: on its own, on a receipt, on an outcome.
  // (An `accept` vector deliberately does not; the caller exempts it.)
  const checkRefusal = (r, at) => {
    if (r === null || typeof r !== "object") return; // a structural matter, and the schema's to report
    if (!REGISTERED_REFUSALS.has(r.class)) bad.push(`${at}: refusal class '${r.class}' is not in the closed vocabulary`);
    if (r.class !== "providerRefused") return;
    if (typeof r.reason !== "string" || !IDENTIFIER.test(r.reason))
      bad.push(`${at}.reason: ${JSON.stringify(r.reason)} is not an identifier under the §7 lexical rule`);
    if (typeof r.detail !== "string") bad.push(`${at}.detail: ${JSON.stringify(r.detail)} is not a string`);
  };
  if (document.kind === "refusal") checkRefusal(body, ".body");
  if (document.kind === "submissionReceipt") (body.rejected ?? []).forEach((r, i) => checkRefusal(r.reason, `.body.rejected[${i}].reason`));

  // §5.4 — a refused outcome carries the provider's refusal (`providerRefused`),
  // and only a refused outcome carries one.
  const checkOutcomeRefusal = (outcome, at) => {
    const carried = outcome.refusal !== undefined && outcome.refusal !== null;
    if (outcome.status === "refused" && !carried) bad.push(`${at}: status 'refused' and no refusal carried`);
    if (outcome.status !== "refused" && carried) bad.push(`${at}: a refusal carried by a '${outcome.status}' outcome`);
    if (carried) {
      if (typeof outcome.refusal === "object" && outcome.refusal.class !== "providerRefused")
        bad.push(`${at}.refusal: a refused outcome's refusal must have class 'providerRefused', got '${outcome.refusal.class}'`);
      checkRefusal(outcome.refusal, `${at}.refusal`);
    }
  };
  if (document.kind === "fitOutcome") checkOutcomeRefusal(body, ".body");
  if (document.kind === "outcomePage") body.outcomes.forEach((o, i) => checkOutcomeRefusal(o, `.body.outcomes[${i}]`));

  // §3.1 rule 14 — nesting depth is bounded at 64 levels.
  const MAX_NESTING_DEPTH = 64;
  const exceedsDepth = (value, depth) => {
    if (depth > MAX_NESTING_DEPTH) return true;
    if (value === null || typeof value !== "object") return false;
    if (Array.isArray(value)) return value.some((item) => exceedsDepth(item, depth + 1));
    return Object.values(value).some((v) => exceedsDepth(v, depth + 1));
  };
  if (exceedsDepth(document, 0)) bad.push(`document nesting depth exceeds maximum of ${MAX_NESTING_DEPTH}`);

  return bad;
}

/** The composite key's canonical bytes, re-derived from a PARSED document
 *  — deliberately a second implementation of §3, independent of emit.mjs,
 *  so agreement between them is evidence rather than a shared bug. */
function canonicalCompositeKey(key) {
  const s = JSON.stringify;
  const contentRef = (c) =>
    c === null ? "null" : `{"format":${s(c.format)},"hash":${s(c.hash)},"rowCount":${c.rowCount === null ? "null" : s(c.rowCount)}}`;
  const vintage = (v) => `{"datasetId":${s(v.datasetId)},"version":${v.version},"contentRef":${contentRef(v.contentRef)}}`;
  return `{"specHash":${s(key.specHash)},"vintage":${vintage(key.vintage)},"seed":${s(key.seed)},"providerId":${s(key.providerId)},"providerVersion":${s(key.providerVersion)}}`;
}

for (const vector of manifest.vectors) {
  let document;
  try {
    document = readDocument(vector.file);
  } catch (error) {
    if (vector.kind === "reject") continue; // unparseable is a valid refusal
    fail(`${vector.id}: ${error.message}`);
    continue;
  }

  const structural = structuralViolations(document);
  const rules = vector.kind === "accept" ? [] : ruleViolations(document);

  if (vector.kind === "reject") {
    const caught = vector.detect === "schema" ? structural : rules;
    if (caught.length === 0)
      fail(`${vector.id} is a reject vector that ${vector.detect} validation ACCEPTED — the check is not happening`);
    if (vector.detect === "rule" && structural.length > 0)
      fail(`${vector.id} claims detect:"rule" but the schema already rejects it — mislabelled, and the rule is untested`);
  } else if (structural.length > 0 || rules.length > 0) {
    fail(`${vector.id}\n  ${[...structural, ...rules].join("\n  ")}`);
  }
}
pass("structure and rules: every accepted vector validates, every reject vector is caught by the means it declares");

// 4b. Every member the schema types as a content address has a reject vector
// for its form (§4.1). The members come from the schema, so one added there
// is asked about here before anybody remembers to.
const COMMON = resolve(here, "../schemas/v1/common.schema.json");
const typedAs = (schema) => schema?.$ref?.split("/").pop();
const SOUND_ADDRESS = "sha256:" + "0".repeat(64);

/** Every member of `definitions` typed as a content address, alone or as the
 *  items of a list, as `definition.member`. */
const contentAddressMembers = (definitions) =>
  Object.entries(definitions).flatMap(([definition, schema]) =>
    Object.entries(schema.properties ?? {})
      .filter(([, typed]) => [typed, typed.items].some((t) => typedAs(t) === "contentAddress"))
      .map(([name]) => `${definition}.${name}`),
  );

/** Visit each content address a value carries where `schema` puts one:
 *  `visit(member, hash, replace)`. */
function eachContentAddress(value, schema, visit, member = "", replace = () => {}) {
  if (value === null || value === undefined || schema === undefined) return;
  const definition = typedAs(schema);
  if (definition === "contentAddress") return visit(member, value, replace);
  const definitions = loadSchema(COMMON).$defs;
  if (definition) return eachContentAddress(value, definitions[definition], visit, definition, replace);
  for (const branch of schema.oneOf ?? []) eachContentAddress(value, branch, visit, member, replace);
  if (Array.isArray(value))
    value.forEach((item, i) => eachContentAddress(item, schema.items, visit, member, (v) => { value[i] = v; }));
  else if (typeof value === "object")
    for (const [name, typed] of Object.entries(schema.properties ?? {}))
      eachContentAddress(value[name], typed, visit, `${member}.${name}`, (v) => { value[name] = v; });
}

/** The member whose form is the one thing wrong with the document's shape:
 *  with a content address put there, nothing else is. */
function formRejected(source) {
  const document = structuredClone(source);
  const { pattern } = loadSchema(COMMON).$defs.contentAddress;
  const malformed = [];
  eachContentAddress(document.body, { $ref: `#/$defs/${document.kind}` }, (member, hash, replace) => {
    if (!new RegExp(pattern, "u").test(hash)) malformed.push([member, replace]);
  });
  if (malformed.length !== 1) return undefined;
  malformed[0][1](SOUND_ADDRESS);
  return structuralViolations(document).length === 0 ? malformed[0][0] : undefined;
}

function contentAddressCoverage(definitions, vectors) {
  const members = contentAddressMembers(definitions);
  const references = JSON.stringify(definitions).split('"#/$defs/contentAddress"').length - 1;
  const rejected = new Set(
    vectors.filter((v) => v.kind === "reject" && v.detect === "schema").map((v) => formRejected(readDocument(v.file))),
  );
  return [
    // A reference in a place this does not look would be a member nobody asks about.
    ...(references === members.length && references > 0
      ? []
      : [`the schema refers to a content address ${references} times and ${members.length} members were found`]),
    ...members.filter((m) => !rejected.has(m)).map((m) => `'${m}' is a content address (§4.1) and no reject vector gives it another form`),
  ];
}
const unasked = contentAddressCoverage(loadSchema(COMMON).$defs, manifest.vectors);
unasked.forEach(fail);
if (unasked.length === 0) pass("content addresses: every member the schema types as one has a reject vector for its form");

// 5. Self-test — prove each layer goes red (§9.3).
if (selfTest) {
  const outcome = readDocument("fit-outcome/outcome.json");
  const probes = [
    [
      "a missing required member",
      () => structuralViolations({ envelopeVersion: 1, kind: "vintageRef" }).length > 0,
    ],
    [
      "an unexpected member",
      () =>
        structuralViolations({ envelopeVersion: 1, kind: "vintageRef", body: { datasetId: "d", version: 1, contentRef: null }, extra: 1 })
          .length > 0,
    ],
    [
      "a 64-bit integer without its sign prefix",
      () => {
        const mutated = structuredClone(outcome);
        mutated.body.compositeKey.seed = "20260720";
        return structuralViolations(mutated).length > 0;
      },
    ],
    [
      "a bare hex string where a content address is declared",
      () => {
        const mutated = structuredClone(outcome);
        mutated.body.compositeKeyHash = "4c12ef9952b7c0b39deca890926521a046c22871ae6fe01021a5faebfa28ec39";
        return structuralViolations(mutated).length > 0;
      },
    ],
    [
      "a content address member with no reject vector for its form, for each such member",
      () => {
        const { $defs } = loadSchema(COMMON);
        return contentAddressMembers($defs).every((member) => {
          const others = manifest.vectors.filter(
            (v) => v.kind !== "reject" || v.detect !== "schema" || formRejected(readDocument(v.file)) !== member,
          );
          const reported = contentAddressCoverage($defs, others);
          return reported.length === 1 && reported[0].includes(`'${member}'`);
        });
      },
    ],
    [
      "a member the schema newly types as a content address, and one it types where this does not look",
      () => {
        const { $defs } = loadSchema(COMMON);
        const address = { $ref: "#/$defs/contentAddress" };
        const added = contentAddressCoverage({ ...$defs, probe: { properties: { hash: address } } }, manifest.vectors);
        const hidden = contentAddressCoverage({ ...$defs, probe: { additionalProperties: address } }, manifest.vectors);
        return added.length === 1 && added[0].includes("'probe.hash'") && hidden.length === 1;
      },
    ],
    [
      "a composite-key hash that does not match its own key",
      () => {
        const mutated = structuredClone(outcome);
        mutated.body.compositeKey.providerVersion = "9.9.9";
        return ruleViolations(mutated).length > 0;
      },
    ],
    [
      "a specHash minted over the payload as rendered rather than canonicalised",
      () => {
        const rendered = '{ "b": 1, "a": 2 }';
        return (
          ruleViolations({
            kind: "fitSubmission",
            body: {
              specPayload: rendered,
              specHash: "sha256:" + sha256Hex(Buffer.from(rendered, "utf8")),
              specHashAlgorithm: REGISTERED_SPEC_HASH_ALGORITHM,
            },
          }).length > 0
        );
      },
    ],
    [
      "a pipeline hash that is not the digest of the canonical document it travels with",
      () => {
        const sound = readDocument("spec-hash/pipeline-empty.json").body;
        return (
          ruleViolations({ kind: "fitSubmission", body: sound }).length === 0 &&
          ruleViolations({
            kind: "fitSubmission",
            body: { ...sound, specPayload: '[{"$type":"distinct"}]' },
          }).length > 0
        );
      },
    ],
    [
      "one badly-minted submission inside an otherwise sound batch",
      () => {
        const sound = readDocument("spec-hash/canonical-form.json").body;
        return (
          ruleViolations({
            kind: "fitSubmissionBatch",
            body: { batchId: "b", submissions: [sound, { ...sound, specPayload: '{"a":1}' }] },
          }).length > 0
        );
      },
    ],
    [
      "a unit text that is not a unit",
      () => {
        const units = readDocument("fit-outcome/outcome-units.json");
        units.body.diagnosticUnits.mae = "c GBP";
        return ruleViolations(units).length > 0;
      },
    ],
    [
      "a unit text that is a unit but not its canonical text",
      () => {
        const units = readDocument("fit-outcome/outcome-units.json");
        units.body.diagnosticUnits.mae = "s-1.c[GBP]";
        return ruleViolations(units).length > 0;
      },
    ],
    [
      "a unit for a diagnostic the outcome does not carry",
      () => {
        const units = readDocument("fit-outcome/outcome-units.json");
        units.body.diagnosticUnits.aic = "1";
        return ruleViolations(units).length > 0;
      },
    ],
    [
      "a verdict in grams over a diagnostic in kilograms",
      () => {
        const units = readDocument("fit-outcome/outcome-units.json");
        units.body.gateVerdicts.find((v) => v.name === "rmse").unit = "g";
        return ruleViolations(units).length > 0;
      },
    ],
    [
      "a verdict stating no unit over a diagnostic that has one",
      () => {
        const units = readDocument("fit-outcome/outcome-units.json");
        delete units.body.gateVerdicts.find((v) => v.name === "rmse").unit;
        return ruleViolations(units).length > 0;
      },
    ],
    [
      "the unit reader agreeing with the canonical texts it must accept (a reader that refused everything would pass the probes above)",
      () =>
        ["1", "kg", "c[GBP]", "kg.m/s2", "/min", "k[GBP]", "mL", "[in_i]2", "N.m", "mg/dL"].every((t) => unitTextViolation(t) === null) &&
        // §3.5's worked examples: each parses, and each names its canonical text.
        [["s-1", "/s"], ["m.kg", "kg.m"], ["m.m", "m2"], ["ml", "mL"], ["kg/(m.s2)", "kg/m/s2"]].every(([text, written]) =>
          (unitTextViolation(text) ?? "").includes(`'${written}'`),
        ) &&
        ["kg m", "kilogram", "kmin", "10*3", "Cel", "[CFU]", "{beats}/min", ""].every((t) => unitTextViolation(t) !== null),
    ],
    [
      "a snapshot whose stated identity does not match its own key",
      () => {
        const snapshot = readDocument("output-snapshot/snapshot.json");
        snapshot.body.compositeKey.seed = "+1";
        return ruleViolations(snapshot).length > 0;
      },
    ],
    [
      "a quantity scope written as the empty string rather than omitted",
      () => {
        const snapshot = readDocument("output-snapshot/snapshot.json");
        snapshot.body.quantities[0].scope = "";
        return structuralViolations(snapshot).length > 0;
      },
    ],
    [
      "a quantity unit that is a unit but not its canonical text",
      () => {
        const snapshot = readDocument("output-snapshot/snapshot.json");
        snapshot.body.quantities[0].unit = "s-1";
        return ruleViolations(snapshot).length > 0;
      },
    ],
    [
      "a scorecard row with a strength outside the closed vocabulary",
      () => {
        const card = readDocument("scorecard/scorecard.json");
        card.body.rows[0].strength = "strong";
        return structuralViolations(card).length > 0;
      },
    ],
    [
      "an unevaluated scorecard row carrying a margin",
      () => {
        const card = readDocument("scorecard/scorecard-unit-mismatch.json");
        card.body.rows[1].margin = 0;
        return ruleViolations(card).length > 0;
      },
    ],
    [
      "a scorecard row naming its quantity's whole-model scope as the empty string",
      () => {
        const card = readDocument("scorecard/scorecard-quantity.json");
        card.body.rows[2].quantity.scope = "";
        return structuralViolations(card).length > 0;
      },
    ],
    [
      "a scorecard row naming its quantity's unit in a text that is a unit but not its canonical one",
      () => {
        const card = readDocument("scorecard/scorecard-quantity.json");
        card.body.rows[0].quantity.unit = "s-1";
        return ruleViolations(card).length > 0;
      },
    ],
    [
      "a quantity citing a routine by a definition hash that is not a content address",
      () => {
        const snapshot = readDocument("output-snapshot/snapshot-routine.json");
        const sound = structuralViolations(snapshot).length === 0;
        snapshot.body.quantities.find((q) => q.routine).routine.definitionHash = "2";
        return sound && structuralViolations(snapshot).length > 0;
      },
    ],
    [
      "a cited routine carrying a status, which does not cross",
      () => {
        const card = readDocument("scorecard/scorecard-routine.json");
        card.body.rows.find((r) => r.routines).routines[0].status = "validated";
        return structuralViolations(card).length > 0;
      },
    ],
    [
      "a scorecard row citing one routine name and version under two definitions",
      () => {
        const card = readDocument("scorecard/scorecard-routine.json");
        const sound = ruleViolations(card).length === 0;
        const row = card.body.rows.find((r) => r.routines?.length === 2);
        row.routines[0].version = row.routines[1].version;
        return sound && ruleViolations(card).length > 0;
      },
    ],
    [
      "two gates of one name in a submission",
      () => {
        const submission = readDocument("fit-submission/submission.json");
        return (
          ruleViolations(submission).length === 0 &&
          ruleViolations({ ...submission, body: { ...submission.body, gates: [submission.body.gates[0], submission.body.gates[0]] } })
            .length > 0
        );
      },
    ],
    [
      "a status filter naming a status §7.7 does not register",
      () => {
        const query = readDocument("registry-query/query.json");
        return (
          ruleViolations(query).length === 0 &&
          ruleViolations({ ...query, body: { ...query.body, statuses: ["archived"] } }).length > 0
        );
      },
    ],
    [
      "a §7.9 row with no reject vector, and a reject vector with no row",
      () =>
        rejectClassCoverage(SPECIFICATION, manifest.vectors).length === 0 &&
        rejectClassCoverage(SPECIFICATION, manifest.vectors.filter((v) => v.reject !== "query-status-unknown")).length > 0 &&
        rejectClassCoverage(SPECIFICATION, [...manifest.vectors, { kind: "reject", reject: "not-a-class" }]).length > 0,
    ],
    [
      "any class decided against executor state losing its vector, or keeping it as a plain reject",
      () =>
        Object.keys(STATE_RULES).every(
          (c) =>
            rejectClassCoverage(SPECIFICATION, manifest.vectors.filter((v) => v.reject !== c)).length > 0 &&
            rejectClassCoverage(SPECIFICATION, manifest.vectors.map((v) => (v.reject === c ? { ...v, kind: "reject" } : v))).length > 0,
        ),
    ],
    [
      "a class the text names and §7.9 does not tabulate, and a refusal §7.9 does not give the class",
      () =>
        rejectClassCoverage(SPECIFICATION + "\nrefused (`query-page-unknown`)\n", manifest.vectors).length > 0 &&
        rejectClassCoverage(
          SPECIFICATION,
          manifest.vectors.map((v) => (v.kind === "stateful-reject" ? { ...v, refusal: "notFound" } : v)),
        ).length > 0,
    ],
    [
      "a refusal class §5.7.3 does not place, and one it decides against executor state that no §7.9 class emits",
      () => {
        const placement = (find, replacement) => {
          const text = SPECIFICATION.replace(find, replacement);
          return text !== SPECIFICATION && refusalPlacement(text).length > 0;
        };
        return (
          refusalPlacement(SPECIFICATION).length === 0 &&
          placement(/^\| `storageFailure` \| a fault .*\n/m, "") &&
          placement("| `storageFailure` | a fault |", "| `storageFailure` | executor state |") &&
          placement("| `budgetDenied` | executor state |", "| `budgetDenied` | a policy |") &&
          placement(/^(\| `unspecified` \| `message`)/m, "| `quarantined` | `reason` (string) | A class nobody placed. |\n$1")
        );
      },
    ],
    [
      "a stateful-reject request its stated state does not condemn, and a state that is missing or of the wrong kind",
      () => {
        const probe = (reject, state, file) =>
          statefulViolations({ reject, state }, readDocument(file), manifest.vectors, readDocument).length > 0;
        const mismatch = "vintage-content-ref-mismatch";
        const cursor = "query-cursor-invalid";
        return (
          // The same state, and the document beside each vector that it does not condemn.
          probe(mismatch, ["vintage-ref/resolved.json"], "vintage-ref/ref.json") &&
          probe(mismatch, ["vintage-ref/resolved.json"], "vintage-ref/ref-unpinned.json") &&
          probe(cursor, ["registry-query/page.json"], "registry-query/query-any.json") &&
          probe(cursor, ["registry-query/page.json"], "registry-query/query.json") &&
          probe(cursor, [], "registry-query/stateful-cursor-invalid.json") &&
          probe(cursor, ["vintage-ref/resolved.json"], "registry-query/stateful-cursor-invalid.json") &&
          probe(cursor, ["registry-query/reject-limit.json"], "registry-query/stateful-cursor-invalid.json") &&
          // And the two vectors themselves are condemned, so the probes above are not refusing everything.
          !probe(mismatch, ["vintage-ref/resolved.json"], "vintage-ref/stateful-content-ref-mismatch.json") &&
          !probe(cursor, ["registry-query/page.json"], "registry-query/stateful-cursor-invalid.json")
        );
      },
    ],
    [
      "a row count one side does not know read as a contradiction, and two stated counts that differ let through",
      () => {
        const v = stateful.find((s) => s.id === "vintage-ref/stateful-row-count-mismatch");
        const request = readDocument(v.file);
        const own = readDocument(v.state[0]).body.ref.contentRef;
        const condemned = (carried, resolved) => {
          const read = (file) => {
            const { kind, body } = readDocument(file);
            return { kind, body: { ...body, ref: { ...body.ref, contentRef: { ...own, rowCount: resolved } } } };
          };
          const asked = { ...request, body: { ...request.body, contentRef: { ...own, rowCount: carried } } };
          return statefulViolations(v, asked, manifest.vectors, read).length === 0;
        };
        const stated = request.body.contentRef.rowCount;
        return (
          // The vector states a count and differs from its state in that alone.
          JSON.stringify(request.body.contentRef) === JSON.stringify({ ...own, rowCount: stated }) &&
          condemned(stated, own.rowCount) &&
          !condemned(own.rowCount, own.rowCount) &&
          !condemned(null, own.rowCount) &&
          !condemned(stated, null) &&
          !condemned(null, null)
        );
      },
    ],
    [
      "a fit keyed by any ref but the executor's own resolution, whichever side does not know the row count",
      () => {
        const failing = (refOf) =>
          keyedVectors
            .filter((v) => keyViolations(v, readDocument(v.file), manifest.vectors, readDocument, refOf).length > 0)
            .map((v) => (readDocument(v.file).body.vintage.contentRef.rowCount === null ? "caller" : "own"))
            .sort()
            .join();
        const counting = (choose) => (carried, own) =>
          ({ ...own, contentRef: { ...own.contentRef, rowCount: choose(carried.contentRef.rowCount, own.contentRef.rowCount) } });
        return (
          failing(keyedRef) === "" &&
          failing((carried) => carried) === "caller,own" &&
          // Each merging of the two passes the vector the other fails, so neither vector stands in for the other.
          failing(counting((a, b) => b ?? a)) === "own" &&
          failing(counting((a, b) => (a === null ? a : b))) === "caller"
        );
      },
    ],
    [
      "a stateful-accept vector that names another key or none, that its state refuses, or whose ref is already the resolution",
      () =>
        keyedVectors.every((v) => {
          const request = readDocument(v.file);
          const others = keyedVectors.filter((o) => o.key !== v.key);
          const probe = (vector, change = {}) =>
            keyViolations({ ...v, ...vector }, { ...request, body: { ...request.body, ...change } }, manifest.vectors, readDocument).length > 0;
          return (
            !probe({}) &&
            others.length > 0 &&
            others.every((o) => probe({ key: o.key })) &&
            probe({ key: undefined }) &&
            probe({ key: "fit-outcome/outcome.json" }) &&
            v.state.every((dropped) => probe({ state: v.state.filter((file) => file !== dropped) })) &&
            probe({}, { seed: "+1" }) &&
            probe({}, { providerKind: "reference-mean" }) &&
            probe({}, { providerKind: "hierarchical-bayes" }) &&
            probe({}, { vintage: { ...request.body.vintage, version: 8 } }) &&
            probe({}, { vintage: readDocument(v.state[0]).body.ref }) &&
            // Carrying no content ref at all is keyed by the resolution as well.
            !probe({}, { vintage: { ...request.body.vintage, contentRef: null } })
          );
        }),
    ],
    [
      "a constructed cursor that names no outcome its state registers, or that the state says was issued",
      () => {
        // The vector is only worth having while its cursor names a registered
        // outcome another follows: that is the one an executor pages from.
        const v = stateful.find((s) => s.id === "registry-query/stateful-cursor-constructed");
        const request = readDocument(v.file);
        const page = readDocument(v.state[0]).body;
        const named = Buffer.from(request.body.page.cursor, "base64url").toString("utf8");
        const issuing = (nextCursor) => (file) => {
          const document = readDocument(file);
          return { ...document, body: { ...document.body, nextCursor } };
        };
        const violations = (nextCursor) => statefulViolations(v, request, manifest.vectors, issuing(nextCursor)).length;
        return (
          page.outcomes.slice(0, -1).some((o) => o.compositeKeyHash === named) &&
          violations(page.nextCursor) === 0 &&
          violations(request.body.page.cursor) > 0
        );
      },
    ],
    [
      "a cursor paged by a query that differs from its own in any member, or refused for another limit",
      () => {
        const v = stateful.find((s) => s.id === "registry-query/stateful-cursor-other-query");
        const own = readDocument(v.state[1]);
        const condemned = (change) =>
          statefulViolations(v, { ...own, body: { ...own.body, ...change } }, manifest.vectors, readDocument).length === 0;
        const sent = readDocument("registry-query/query.json").body;
        return (
          // The cursor is the one the state says was issued, so nothing but the query condemns it.
          readDocument(v.file).body.page.cursor === readDocument(v.state[0]).body.nextCursor &&
          !condemned({}) &&
          !condemned({ page: { ...own.body.page, limit: 1 } }) &&
          Object.keys(own.body).filter((name) => name !== "page").every((name) => condemned({ [name]: sent[name] }))
        );
      },
    ],
    [
      "a page that gives one provider's diagnostic two units, or a unit and none",
      () => {
        const page = readDocument("registry-query/page-units.json");
        const merged = (change) => ({
          ...page,
          body: { ...page.body, outcomes: page.body.outcomes.map((o) => ({ ...o, compositeKey: { ...o.compositeKey, providerId: "p" }, ...change })) },
        });
        return (
          page.body.outcomes.some((o) => o.diagnosticUnits) &&
          unitConflicts(page).length === 0 &&
          unitConflicts(merged({})).length > 0 &&
          unitConflicts(merged({ diagnosticUnits: { rmse: "kg" } })).length === 0
        );
      },
    ],
    [
      "a stateful-reject vector missing any one document of its state, or put its control request",
      () => {
        const condemned = (v, state, document) => statefulViolations({ ...v, state }, document, manifest.vectors, readDocument).length === 0;
        const vectorOf = (reject) => stateful.find((v) => v.reject === reject);
        const survives = (reject, change) => {
          const v = vectorOf(reject);
          const request = readDocument(v.file);
          return !condemned(v, v.state, { ...request, body: { ...request.body, ...change(request.body) } });
        };
        return (
          stateful.every(
            (v) =>
              condemned(v, v.state, readDocument(v.file)) &&
              v.state.every((dropped) => !condemned(v, v.state.filter((file) => file !== dropped), readDocument(v.file))),
          ) &&
          // §9.1.1's controls, for the vectors whose state one can be asked in.
          survives("vintage-not-found", () => readDocument("vintage-ref/resolved.json").body.ref) &&
          survives("submission-gate-unit-mismatch", (b) => ({ gates: b.gates.map((g) => (g.unit === "g" ? { ...g, unit: "kg" } : g)) })) &&
          survives("submission-provider-unknown", () => ({ providerKind: "reference-linear" })) &&
          survives("score-artifact-not-found", () => ({ artifactKeyHash: readDocument("fit-outcome/outcome.json").body.compositeKeyHash })) &&
          survives("score-input-unavailable", (b) => ({ input: { ...b.input, version: 7 } }))
        );
      },
    ],
    [
      "a gate that states no unit over a diagnostic reported in one, and a unit over one reported in none",
      () => {
        const v = stateful.find((s) => s.reject === "submission-gate-unit-mismatch");
        const request = readDocument(v.file);
        const gated = (gate) =>
          statefulViolations(v, { ...request, body: { ...request.body, gates: [gate] } }, manifest.vectors, readDocument).length === 0;
        return (
          gated({ name: "rmse", threshold: 2, direction: "atMost" }) &&
          gated({ name: "elasticity", threshold: 2, unit: "1", direction: "atMost" }) &&
          !gated({ name: "rmse", threshold: 2, unit: "kg", direction: "atMost" }) &&
          !gated({ name: "elasticity", threshold: 2, direction: "atMost" })
        );
      },
    ],
    [
      "a stateful-reject request its state condemns under a second class",
      () => {
        const v = stateful.find((s) => s.reject === "submission-budget-spent");
        const request = readDocument(v.file);
        const also = (change) =>
          statefulViolations(v, { ...request, body: { ...request.body, ...change } }, manifest.vectors, readDocument).length > 0;
        return also({ providerKind: "hierarchical-bayes" }) && also({ vintage: { ...request.body.vintage, version: 8 } }) && !also({ seed: "+1" });
      },
    ],
    [
      "an unregistered refusal class on a non-accept vector",
      () => ruleViolations({ kind: "refusal", body: { class: "notAClass" } }).length > 0,
    ],
    [
      "a provider's refusal whose reason is free text, or that has no detail",
      () => {
        const refused = readDocument("refusal/provider-refused.json");
        return (
          ruleViolations(refused).length === 0 &&
          ruleViolations({ ...refused, body: { ...refused.body, reason: "Input outside range" } }).length > 0 &&
          ruleViolations({ ...refused, body: { class: "providerRefused", reason: refused.body.reason } }).length > 0
        );
      },
    ],
    [
      "a refused outcome with no refusal, a refusal on a non-refused outcome, or a non-providerRefused refusal on a refused outcome",
      () => {
        const refused = readDocument("fit-outcome/outcome-refused.json");
        const { refusal, ...withoutRefusal } = refused.body;
        return (
          ruleViolations(refused).length === 0 &&
          ruleViolations({ ...refused, body: withoutRefusal }).length > 0 &&
          ruleViolations({ ...refused, body: { ...refused.body, status: "failed" } }).length > 0 &&
          ruleViolations({ ...refused, body: { ...refused.body, refusal: { ...refusal, reason: "" } } }).length > 0 &&
          ruleViolations({ ...refused, body: { ...refused.body, refusal: { class: "storageFailure", reason: "disk full" } } }).length > 0
        );
      },
    ],
    [
      "a '-0' int64 value in a schema-validated document",
      () => {
        const submission = readDocument("fit-submission/submission.json");
        return (
          structuralViolations(submission).length === 0 &&
          structuralViolations({ ...submission, body: { ...submission.body, seed: "-0" } }).length > 0
        );
      },
    ],
    [
      "a document nested deeper than 64 levels",
      () => {
        let deep = 0;
        for (let i = 0; i < 65; i++) deep = [deep];
        return ruleViolations({ kind: "unknown", body: deep }).length > 0;
      },
    ],
    [
      "a receipt whose lists do not partition its indices",
      () =>
        ruleViolations({
          kind: "submissionReceipt",
          body: { batchId: "b", itemCount: 3, accepted: [{ index: 0, jobId: "j" }], rejected: [] },
        }).length > 0,
    ],
    [
      "predictions landing in the dataset they came from",
      () =>
        ruleViolations({
          kind: "scoreRequest",
          body: { artifactKeyHash: "sha256:" + "0".repeat(64), input: { datasetId: "d", version: 1, contentRef: null }, outputDatasetId: "d" },
        }).length > 0,
    ],
    [
      "a schema keyword this validator does not implement",
      () => {
        const before = failures;
        const report = console.error;
        console.error = () => {}; // the probe's own FAIL line is expected, not news
        auditKeywords({ type: "string", format: "email" }, "", "<probe>");
        console.error = report;
        const detected = failures > before;
        failures = before;
        return detected;
      },
    ],
  ];

  for (const [name, detected] of probes) {
    if (detected()) console.log(`ok   self-test detects ${name}`);
    else fail(`self-test: NOT detected — ${name}`);
  }
}

if (failures > 0) {
  console.error(`\n${failures} corpus defect(s).`);
  process.exit(1);
} else if (checks === 0) {
  console.error("no checks ran");
  process.exit(1);
} else {
  console.log(
    `\n${manifest.vectors.length} vectors validated across ${manifest.families.length} families and ${Object.keys(manifest.profiles).length} profiles (${relative(here, resolve(here, "../schemas/v1"))}).`,
  );
}
