# validator-core

A self-contained SHACL validation engine: parse JSON-LD/Turtle into RDF,
validate against SHACL shapes (real ones, or ones heuristically inferred
from a plain OWL/RDFS ontology when none exist), and produce a clean,
JSON-serializable report.

## Zero dependency on the rest of this app

Every file in this folder only imports from npm packages (`n3`, `jsonld`,
`rdf-validate-shacl`, `oxigraph`) — never from `@/config`, `@/lib`, `@/hooks`, or
React. That's enforced by convention, not tooling, so keep it that way if
you extend this folder.

## Extracting this into its own project

```bash
mkdir my-shacl-validator && cd my-shacl-validator
npm init -y
npm install n3 jsonld rdf-validate-shacl oxigraph
mkdir src
cp -r <this-folder>/*.ts src/
```

Then use it directly:

```ts
import { parseRdfText, validate, inferShapesFromOntology, EPCIS_CORE_SCHEMA } from "./src";

const { quads: dataQuads } = await parseRdfText(dataText, "jsonld");
const { quads: shapeQuads } = await parseRdfText(shapesText, "turtle");

// For EPCIS data, pass the EPCIS core schema (merge in your own vocabulary's schema too):
const report = await validate(shapeQuads, dataQuads, { schema: EPCIS_CORE_SCHEMA });
console.log(report.conforms, report.counts, report.results);

// ALWAYS check coverage before reporting success: SHACL also says
// conforms=true when no shape selected any node at all.
if (report.coverage.totalFocusNodes === 0) console.warn("nothing was checked");
```

### Why `schema` matters (vacuous conformance)

SHACL selects focus nodes by explicit `rdf:type` and by `rdfs:subClassOf`
triples *in the data graph*; it does no RDFS reasoning. EPCIS 2.0 JSON-LD
uses concrete event classes (`ObjectEvent`) while shapes usually target
`EPCISEvent`, and leaves nested nodes (`sensorMetadata`, `sensorReport`,
`readPoint`, …) untyped. Without `schema`, such shapes match nothing and
every document "conforms". `entailment.ts` adds the missing
`rdfs:subClassOf`, `rdfs:range`-derived `rdf:type` and vocabulary
individual facts before validation; `coverage.ts` reports what was
actually checked.

### SHACL-SPARQL (`sh:sparql`)

`rdf-validate-shacl` covers SHACL Core only. SPARQL-based constraints
(`sh:sparql` / `sh:SPARQLConstraint` with `sh:select`, SHACL §5) are run by
`sparqlConstraints.ts` on [Oxigraph](https://github.com/oxigraph/oxigraph)
(full SPARQL 1.1, WebAssembly), loaded lazily and only when the shapes
graph contains `sh:sparql`. Supported: `sh:prefixes`/`sh:declare`,
pre-bound `$this` (also blank nodes), `$currentShape`, `$shapesGraph`,
`$PATH` for property shapes (incl. property shapes reached via
`sh:property`), `?value` / `?path` / `?message` / `?failure`, `{?var}`
message templates, `sh:deactivated`, severity from the constraint or the
shape. Not supported: SPARQL-based *constraint components*
(`sh:ConstraintComponent` + `sh:validator`/`sh:ask`) and SPARQL-based
targets. A query that can't run (syntax error, undeclared prefix) becomes
an `engineWarnings` entry — never a silent pass. `validate(..., { sparql:
false })` restores the old skip-with-warning behaviour.

Browser deployments need the CSP to allow WebAssembly
(`script-src 'self' 'wasm-unsafe-eval'`) and should serve `.wasm` as
`application/wasm`; with Vite, exclude `oxigraph` from `optimizeDeps`.

No build step, no React, no bundler-specific configuration required
beyond whatever your project already uses for TypeScript + npm packages
(plus the WebAssembly notes above).

## What's here

| File | Purpose |
|---|---|
| `types.ts` | Shared types — `ValidationReport`, `ValidationResultItem`, etc. |
| `rdf.ts` | `parseJsonLd`, `parseTurtle`, `parseRdfText` (format-sniffing wrapper). `parseJsonLd`/`parseRdfText` accept an optional `documentLoader` to control how remote `@context` URLs get resolved — the host app can inject its own resolution strategy (e.g. a known url→file map) without this module needing to know anything about it; omit it to use jsonld.js's normal fetch-based default. |
| `shaclEngine.ts` | `validate(shapeQuads, dataQuads, { schema?, sparql?, languages? })` — wraps `rdf-validate-shacl` (Core) + `sparqlConstraints.ts` (SPARQL), returns a plain report including `coverage`, `inferredTypeCount` and `sparqlConstraintCount` |
| `sparqlConstraints.ts` | `evaluateSparqlConstraints(shapeQuads, dataQuads, { languages? })` — SHACL-SPARQL on Oxigraph (see above); called by `validate()` |
| `owlImports.ts` | `resolveOwlImports(shapeQuads, loader)` — merges graphs referenced by `owl:imports` (transitively, each URL once) into the shapes graph before validation; `validate(..., { importGraph })` calls it. The host supplies the loader (fetching/CORS are its business); a missing loader or failed import becomes an `engineWarnings` entry, and `report.importedGraphs` lists what was merged |
| `messages.ts` | `pickMessage(messages, languages)` — one message per result in the preferred language (`validate(..., { languages })`) |
| `coverage.ts` | `computeShapeCoverage(shapeQuads, dataQuads)` — focus-node count per shape (mirrors the engine's target logic); distinguishes "conforms" from "nothing checked" |
| `entailment.ts` | `RdfsSchema`, `applyRdfsTyping`, `mergeSchemas` — minimal RDFS typing (subClassOf, range, declared individuals) so SHACL targets and `sh:class` can match |
| `epcisSchema.ts` | `EPCIS_CORE_SCHEMA` — generated from the official EPCIS 2.0 ontology by `scripts/generate-epcis-schema.mjs` |
| `inferShapes.ts` | `inferShapesFromOntology(terms)` — heuristic SHACL shapes from OWL/RDFS classes+properties, for when no real SHACL file exists. **Always present shapes from this function to end users as estimated, not authoritative** — see the doc comment on the function for why. |
| `detectDomain.ts` | `detectLikelyDomains(dataQuads, candidates)` — ranks known vocabularies by how many of their term IRIs appear in a data graph, for auto-detecting which shapes apply to arbitrary data |

## What's NOT here (lives in the main app instead)

- Resolving *which* shapes to use from the GS1 manifest/registry
  (`src/lib/shaclAdapter.ts`) — that needs the manifest/domain model,
  which is app-specific.
- The React UI (`src/pages/ValidatePage.tsx`,
  `src/components/validator/*`) — upload/drag-and-drop/URL input, the
  report view with drill-down, etc.

If you're extracting this for reuse elsewhere, those two are the parts
you'd rewrite for your own host app; this folder is the part you keep.
