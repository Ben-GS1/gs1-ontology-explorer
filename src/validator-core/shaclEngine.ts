import { DataFactory, type Quad, type Store, type Term } from "n3";
import { parentShapesOf, shapeStore, shapeTermFor, shapeToTurtle } from "./shapeSource";
// @rdfjs/dataset ships no TypeScript types; ambient declaration below.
import rdfDataset from "@rdfjs/dataset";
import type { Severity, ValidationReport, ValidationResultItem } from "./types";
import { computeShapeCoverage } from "./coverage";
import { applyRdfsTyping, type RdfsSchema } from "./entailment";
import { pickMessage } from "./messages";
import { evaluateSparqlConstraints, hasSparqlConstraints } from "./sparqlConstraints";
import { resolveOwlImports, type ImportGraphLoader } from "./owlImports";

// rdf-validate-shacl has official types but they require a real rdfjs
// DatasetCore (not a bare array) for both the constructor and .validate().
// This is the minimal shape of what this module actually calls.
interface ShaclValidatorLike {
  validate: (dataset: unknown) => Promise<{
    conforms: boolean;
    results: Array<{
      message: Array<{ value: string; language?: string }>;
      severity?: { value: string };
      focusNode?: { value: string };
      path?: { value: string };
      sourceShape?: { value: string };
      sourceConstraintComponent?: { value: string };
      value?: { value: string };
    }>;
  }>;
}

const SH_MESSAGE = DataFactory.namedNode("http://www.w3.org/ns/shacl#message");
const SPARQL_COMPONENT = "http://www.w3.org/ns/shacl#SPARQLConstraintComponent";

function shMessages(store: Store, shape: Term): Array<{ value: string; language?: string }> {
  return store
    .getObjects(shape, SH_MESSAGE, null)
    .filter((t) => t.termType === "Literal")
    .map((t) => ({ value: t.value, language: (t as Term & { language?: string }).language || undefined }));
}

/**
 * Adds, per result, the reporting shape's Turtle source and where its
 * message comes from. rdf-validate-shacl already prefers the shape's own
 * sh:message over its generic text; what it doesn't do is fall back to the
 * enclosing node shape's sh:message when a property shape has none — done
 * here, keeping the generic text in `engineMessage`. `shapeQuads` is the
 * full shapes graph (imports merged, sh:sparql still in), so SPARQL
 * shapes print completely.
 */
function annotateWithShapes(results: ValidationResultItem[], shapeQuads: Quad[], languages?: string[]): void {
  if (results.length === 0) return;
  const store = shapeStore(shapeQuads);
  const sourceCache = new Map<string, string | undefined>();
  for (const r of results) {
    const shape = r.sourceShape ? shapeTermFor(store, r.sourceShape) : undefined;
    if (r.sourceShape && !sourceCache.has(r.sourceShape)) {
      sourceCache.set(r.sourceShape, shape ? shapeToTurtle(store, shape) : undefined);
    }
    r.shapeSource = r.sourceShape ? sourceCache.get(r.sourceShape) : undefined;

    if (r.sourceConstraintComponent === SPARQL_COMPONENT) {
      // sh:message sits on the sh:sparql constraint node; sparqlConstraints.ts already used it.
      r.messageSource = r.message ? "shape" : "engine";
      continue;
    }
    if (shape && shMessages(store, shape).length > 0) {
      r.messageSource = "shape";
      continue;
    }
    const parentMessage = shape
      ? parentShapesOf(store, shape)
          .map((p) => pickMessage(shMessages(store, p), languages))
          .find((m): m is string => Boolean(m))
      : undefined;
    if (parentMessage) {
      r.engineMessage = r.message || undefined;
      r.message = parentMessage;
      r.messageSource = "parentShape";
    } else {
      r.messageSource = "engine";
    }
  }
}

function severityFromIri(iri: string | undefined): Severity {
  if (!iri) return "Violation";
  if (iri.endsWith("Warning")) return "Warning";
  if (iri.endsWith("Info")) return "Info";
  return "Violation";
}

const SH = "http://www.w3.org/ns/shacl#";
const SH_SPARQL = SH + "sparql";

/**
 * rdf-validate-shacl (the Core engine this module wraps) does not support
 * SHACL-SPARQL constraints (sh:sparql): a shapes graph containing even one
 * makes the *entire* engine call throw ("Cannot find validator for
 * constraint component ...SPARQLConstraintComponent"), aborting every
 * other shape's results too.
 *
 * So every sh:sparql constraint (and the blank-node structure holding its
 * query/messages) is removed from the graph handed to the Core engine.
 * Those constraints are evaluated separately by sparqlConstraints.ts —
 * unless SPARQL is switched off (options.sparql === false), in which case
 * a warning per skipped constraint tells the user "this part of your
 * shapes file was not checked" rather than silently validating less than
 * it looks like.
 */
function stripUnsupportedConstraints(
  shapeQuads: Quad[],
  warnSkipped: boolean
): { quads: Quad[]; warnings: string[] } {
  const sparqlTriples = shapeQuads.filter((q) => q.predicate.value === SH_SPARQL);
  if (sparqlTriples.length === 0) return { quads: shapeQuads, warnings: [] };

  const toRemove = new Set<Quad>();
  const warnings: string[] = [];

  for (const triple of sparqlTriples) {
    toRemove.add(triple);
    // The sh:sparql object is usually a blank node holding the constraint's
    // own sh:select/sh:message/sh:prefixes triples — walk and remove that
    // whole (blank-node-rooted) structure too, not just the link to it.
    const visited = new Set<string>();
    const stack: Term[] = [triple.object];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.termType !== "BlankNode" || visited.has(node.value)) continue;
      visited.add(node.value);
      for (const q of shapeQuads) {
        if (q.subject.equals(node)) {
          toRemove.add(q);
          stack.push(q.object);
        }
      }
    }
    if (warnSkipped)
      warnings.push(
        `Shape "${triple.subject.value}" uses a SHACL-SPARQL constraint (sh:sparql); SPARQL evaluation is ` +
          `switched off, so this part of the shape was skipped.`
      );
  }

  const quads = shapeQuads.filter((q) => !toRemove.has(q));
  return { quads, warnings };
}

export interface ValidateOptions {
  /**
   * RDFS schema (class hierarchy + property ranges) used to type data
   * nodes before validation, so sh:targetClass can match nodes whose
   * class is only implied by the vocabulary — see entailment.ts. Pass
   * EPCIS_CORE_SCHEMA (merged with the domains' own schemas) for EPCIS data.
   */
  schema?: RdfsSchema;
  /**
   * Evaluate SHACL-SPARQL constraints (sh:sparql) with the WebAssembly
   * SPARQL engine — see sparqlConstraints.ts. Default true. When false
   * they are skipped with an engine warning, as before.
   */
  sparql?: boolean;
  /**
   * Preferred languages for result messages, most preferred first. Shapes
   * often state each sh:message in several languages; one is picked (see
   * messages.ts). Default: English, else untagged, else the first one.
   */
  languages?: string[];
  /**
   * Loads graphs referenced by owl:imports in the shapes graph (e.g. a
   * domain SHACL file building on the official EPCIS SHACL). Imports are
   * resolved transitively and merged in before validation — see
   * owlImports.ts. Without a loader, imports are skipped with an engine
   * warning instead of failing the whole run.
   */
  importGraph?: ImportGraphLoader;
}

/**
 * Runs SHACL validation of `dataQuads` against `shapeQuads` and returns a
 * plain, JSON-serializable report — no rdfjs terms leak out, so the UI
 * layer (and anything that wants to persist/transmit a report) doesn't
 * need to know anything about the RDF/JS data model.
 *
 * The report always carries `coverage`: callers must check
 * `coverage.totalFocusNodes` before telling anyone the data "conforms".
 */
export async function validate(
  shapeQuads: Quad[],
  dataQuads: Quad[],
  options: ValidateOptions = {}
): Promise<ValidationReport> {
  const sparqlEnabled = options.sparql !== false;

  // owl:imports first, so the imported shapes take part in everything
  // below (Core, SPARQL, coverage) exactly like local ones.
  const imports = await resolveOwlImports(shapeQuads, options.importGraph);
  shapeQuads = imports.quads;

  const { quads: usableShapeQuads, warnings: engineWarnings } = stripUnsupportedConstraints(
    shapeQuads,
    !sparqlEnabled
  );
  engineWarnings.unshift(...imports.warnings);

  let inferredTypeCount = 0;
  if (options.schema) {
    const entailed = applyRdfsTyping(dataQuads, options.schema);
    dataQuads = [...dataQuads, ...entailed.quads];
    inferredTypeCount = entailed.inferredTypeCount;
  }

  // Dynamic import: this pulls in the whole SHACL engine + its
  // dependency tree, which is worth keeping out of the main app bundle
  // until someone actually opens the validator — see the lazy route in
  // src/App.tsx.
  const { default: SHACLValidator } = await import("rdf-validate-shacl");
  const shapesDataset = rdfDataset.dataset(usableShapeQuads);
  const validator = new SHACLValidator(shapesDataset, {}) as unknown as ShaclValidatorLike;
  const dataset = rdfDataset.dataset(dataQuads);

  let report: Awaited<ReturnType<ShaclValidatorLike["validate"]>>;
  try {
    report = await validator.validate(dataset);
  } catch (err) {
    // Defense in depth: stripUnsupportedConstraints() handles the one
    // documented gap (sh:sparql), but surface any other "engine doesn't
    // support this constraint type" failure the same explicit way rather
    // than letting a raw exception propagate with no usable explanation.
    const message = err instanceof Error ? err.message : String(err);
    if (/Cannot find validator for constraint component/i.test(message)) {
      throw new Error(
        `This shapes graph uses a SHACL constraint type the validation engine doesn't support (${message}). ` +
          `Try removing or simplifying that constraint.`
      );
    }
    throw err;
  }

  const results: ValidationResultItem[] = report.results.map((r) => ({
    message: pickMessage(r.message, options.languages) ?? "",
    severity: severityFromIri(r.severity?.value),
    focusNode: r.focusNode?.value ?? "",
    path: r.path?.value,
    sourceShape: r.sourceShape?.value,
    sourceConstraintComponent: r.sourceConstraintComponent?.value,
    value: r.value?.value,
  }));

  // SHACL-SPARQL constraints, evaluated against the same (entailed) data
  // graph. A constraint that can't run becomes an engine warning, never a
  // silent pass.
  let sparqlConstraintCount = 0;
  if (sparqlEnabled && hasSparqlConstraints(shapeQuads)) {
    const sparql = await evaluateSparqlConstraints(shapeQuads, dataQuads, { languages: options.languages });
    results.push(...sparql.results);
    engineWarnings.push(...sparql.warnings);
    sparqlConstraintCount = sparql.constraintCount;
  }

  annotateWithShapes(results, shapeQuads, options.languages);

  const counts = { violations: 0, warnings: 0, infos: 0 };
  for (const r of results) {
    if (r.severity === "Violation") counts.violations++;
    else if (r.severity === "Warning") counts.warnings++;
    else counts.infos++;
  }

  const coverage = computeShapeCoverage(usableShapeQuads, dataQuads);

  return {
    // SHACL: a graph conforms iff the report has no results (any severity).
    conforms: report.conforms && results.length === report.results.length,
    results,
    counts,
    engineWarnings,
    coverage,
    inferredTypeCount,
    sparqlConstraintCount,
    importedGraphs: imports.imported,
  };
}
