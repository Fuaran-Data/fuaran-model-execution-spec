#!/usr/bin/env node
// Import the `compute-pipeline-sha256-v1` vectors from the Compute pipeline
// wire specification's own corpus (MODEL_EXECUTION_WIRE.md §7.4, §9.4).
//
// The pipeline hash is not this specification's rule. It is defined by the
// Compute pipeline wire specification, §7.1, and certified against that
// specification's corpus. What this corpus carries is a handful of that
// corpus's canonical pipeline documents, each inside a `fitSubmission`
// that names the rule — so a submitter can check that it carries the
// identifier and the hash the way this specification says to.
//
// Those documents are COPIED, never authored here: a pipeline's canonical
// bytes written by hand in this repository would be a second statement of
// a rule this document deliberately does not restate, and the first time
// the two disagreed nobody could say which was wrong. This script is the
// only writer of `pipeline-vectors.json`.
//
//   node import-pipeline.mjs <pipeline specification checkout>
//       Rewrite `pipeline-vectors.json` from that checkout's corpus.
//
//   node import-pipeline.mjs <pipeline specification checkout> --check
//       Compare instead of writing; exit 1 on any difference.
//
// Dependency-free: Node.js built-ins only.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, "pipeline-vectors.json");

/** The specification the vectors come from, as its manifest names itself. */
const SOURCE_SPECIFICATION = "compute-pipeline-wire";
const SOURCE_REPOSITORY = "https://github.com/Fuaran-Core/fuaran-pipeline-specification";
const ALGORITHM = "compute-pipeline-sha256-v1";

/** The pipeline corpus's `hash` vectors carried here, and why each:
 *  the smallest pipeline there is; that specification's worked example;
 *  a fit, which is what a model specification that is a pipeline holds;
 *  the reals at every layout boundary, where the two minting rules of
 *  §7.4 write different bytes; and seeds past 2^53, carried as strings. */
const SELECTED = [
  "pipeline/empty",
  "pipeline/filter-derive-sort",
  "pipeline/fit-predict",
  "pipeline/float-layout",
  "pipeline/kmeans-bootstrap",
];

const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

const die = (message) => {
  console.error(`import-pipeline: ${message}`);
  process.exit(1);
};

const args = process.argv.slice(2);
const check = args.includes("--check");
const checkout = args.find((a) => !a.startsWith("--"));
if (!checkout) die("name a checkout of the Compute pipeline wire specification");

const corpus = join(checkout, "wire-fixtures");
const manifestPath = join(corpus, "manifest.json");
if (!existsSync(manifestPath)) die(`no corpus manifest at '${manifestPath}'`);

const manifestBytes = readFileSync(manifestPath);
const manifest = JSON.parse(manifestBytes.toString("utf8"));
if (manifest.specification !== SOURCE_SPECIFICATION)
  die(`'${manifestPath}' declares specification ${JSON.stringify(manifest.specification)}, not '${SOURCE_SPECIFICATION}'`);
if (manifest.hashAlgorithm !== ALGORITHM)
  die(`that corpus mints under ${JSON.stringify(manifest.hashAlgorithm)}, not '${ALGORITHM}': a different rule is a different identifier (§7.4)`);

const vectors = SELECTED.map((id) => {
  const entry = manifest.vectors.find((v) => v.id === id);
  if (!entry) die(`the pipeline corpus no longer carries '${id}'`);
  if (entry.kind !== "hash") die(`'${id}' is a '${entry.kind}' vector there, not a hash vector`);

  const bytes = readFileSync(join(corpus, entry.file));
  const digest = "sha256:" + sha256Hex(bytes);
  // The pipeline hash is the digest of the canonical document's bytes, so
  // a corpus file that does not digest to its own entry is not canonical.
  if (digest !== entry.digest) die(`'${id}' digests to ${digest}, its own manifest entry says ${entry.digest}`);

  const canonical = bytes.toString("utf8");
  if (!Buffer.from(canonical, "utf8").equals(bytes)) die(`'${id}' is not well-formed UTF-8`);
  return { id, canonical, digest };
});

const document =
  JSON.stringify(
    {
      source: {
        specification: SOURCE_SPECIFICATION,
        repository: SOURCE_REPOSITORY,
        formatVersion: manifest.formatVersion,
        hashAlgorithm: ALGORITHM,
        manifestSha256: sha256Hex(manifestBytes),
      },
      vectors,
    },
    null,
    2,
  ) + "\n";

if (check) {
  const committed = existsSync(target) ? readFileSync(target, "utf8").replace(/\r\n/g, "\n") : null;
  if (committed !== document)
    die(`'pipeline-vectors.json' is not what '${corpus}' produces. Re-import without --check, read the diff, then rewrite the corpus (run.ps1 -Write).`);
  console.log(`ok   pipeline-vectors.json is what the pipeline corpus produces (${vectors.length} vectors)`);
  process.exit(0);
}

writeFileSync(target, document, "utf8");
console.log(`wrote pipeline-vectors.json: ${vectors.length} vectors from ${corpus}`);
