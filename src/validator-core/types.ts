/**
 * src/validator-core — a self-contained SHACL validation engine.
 *
 * IMPORTANT: nothing in this folder imports from anywhere else in the
 * gs1-ontology-explorer app (no "@/config", "@/lib/registryClient", no
 * React). It only depends on published npm packages (n3, jsonld,
 * rdf-validate-shacl, oxigraph). That's deliberate: this folder is designed to be
 * copied verbatim into a different project and keep working — see
 * README.md in this folder for the extraction recipe. The app-specific
 * glue (resolving which shapes to use from the GS1 manifest, React UI)
 * lives outside this folder, in src/lib/shaclAdapter.ts and
 * src/components/validator/.
 */
import type { Quad } from "n3";

export type RdfInputFormat = "jsonld" | "turtle";

export interface ParsedGraph {
  quads: Quad[];
  format: RdfInputFormat;
}

export type Severity = "Violation" | "Warning" | "Info";

export interface ValidationResultItem {
  message: string;
  /**
   * Where `message` comes from:
   *  - "shape": the reporting shape's own sh:message (or, for SHACL-SPARQL,
   *    the constraint's) — what the shape author wrote;
   *  - "parentShape": the reporting property shape has none, so the
   *    sh:message of the node shape holding it (sh:property) is used;
   *  - "engine": no sh:message anywhere — the validation engine's generic
   *    text ("Less than 1 values", …).
   */
  messageSource?: "shape" | "parentShape" | "engine";
  /** The engine's generic text, kept when `message` was replaced by a parent shape's sh:message. */
  engineMessage?: string;
  /** Turtle source of the shape that reported this result (see shapeSource.ts). */
  shapeSource?: string;
  severity: Severity;
  focusNode: string;
  path?: string;
  sourceShape?: string;
  sourceConstraintComponent?: string;
  value?: string;
}

export interface ValidationReport {
  conforms: boolean;
  results: ValidationResultItem[];
  counts: { violations: number; warnings: number; infos: number };
  /**
   * Engine-level notices that aren't SHACL validation results at all —
   * e.g. a shape using a constraint type this engine can't evaluate (see
   * shaclEngine.ts's stripUnsupportedConstraints()). Surfaced separately
   * from `results` because these mean "part of the shapes graph was not
   * checked", which is a materially different, more urgent thing to tell
   * a user than "here's what SHACL found wrong with your data" — silently
   * mixing the two would make an incomplete validation look complete.
   */
  engineWarnings: string[];
  /**
   * How many focus nodes each shape actually selected. `conforms: true`
   * with `coverage.totalFocusNodes === 0` means *nothing was checked* —
   * the UI must never present that as "data conforms". See coverage.ts.
   */
  coverage: ShapeCoverage;
  /** rdf:type facts added before validation via RDFS range typing — see entailment.ts. 0 when no schema was supplied. */
  inferredTypeCount: number;
  /** SHACL-SPARQL constraints (sh:sparql) that were actually evaluated — see sparqlConstraints.ts. */
  sparqlConstraintCount: number;
  /** Graphs merged into the shapes graph via owl:imports (transitively) — see owlImports.ts. Failed imports are in engineWarnings. */
  importedGraphs: Array<{ url: string; tripleCount: number }>;
}

export interface ShapeCoverageEntry {
  /** Shape IRI or blank-node id. */
  shape: string;
  /** sh:name of the shape, if any. */
  name?: string;
  targets: Array<{
    kind: "targetClass" | "targetNode" | "targetSubjectsOf" | "targetObjectsOf" | "implicitClass";
    value: string;
  }>;
  focusNodeCount: number;
}

export interface ShapeCoverage {
  /** Every (non-deactivated) shape that declares a target, least-matched first. */
  shapes: ShapeCoverageEntry[];
  totalShapes: number;
  matchedShapes: number;
  /** Distinct focus nodes across all shapes. */
  totalFocusNodes: number;
}

export interface ShapeSource {
  /** Human label for where this shape graph came from, e.g. a filename or "estimated from ontology". */
  label: string;
  quads: Quad[];
}
