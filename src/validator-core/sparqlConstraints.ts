import type { Quad, Term } from "n3";
import type { Severity, ValidationResultItem } from "./types";
import { pickMessage } from "./messages";

/**
 * SHACL-SPARQL: evaluates SPARQL-based constraints (sh:sparql with a
 * sh:SPARQLConstraint / sh:select), SHACL §5 — the part of SHACL that
 * rdf-validate-shacl (the Core engine wrapped in shaclEngine.ts) does
 * not implement.
 *
 * Engine: Oxigraph (Rust, compiled to WebAssembly; full SPARQL 1.1 incl.
 * property paths, FILTER NOT EXISTS, aggregates, REGEX/REPLACE). Loaded
 * lazily, and only when the shapes graph actually contains sh:sparql.
 *
 * Pre-binding. SHACL requires $this (and $currentShape, $shapesGraph) to
 * be *pre-bound* before the query runs. Oxigraph's JS API has no
 * substitution option, and a VALUES clause can't carry blank nodes — yet
 * the focus node is very often a blank node (bizTransactionList entries,
 * sensorReport, …) and rules test exactly that (isBlank($this)). So each
 * binding is put into the store as a marker triple in a separate named
 * graph, and a GRAPH pattern reading it is inserted as the first element
 * of the query's top-level WHERE group:
 *
 *   SELECT $this WHERE { GRAPH <urn:x-shacl:bind> { <urn:x-shacl:focus> <urn:x-shacl:this> ?this . }
 *                        FILTER (isBlank($this)) … }
 *
 * Being in the same group, every FILTER, BIND and FILTER (NOT) EXISTS of
 * that group sees the binding — equivalent to pre-binding for the query
 * shapes SHACL permits. The data stays in the default graph, untouched;
 * queries never see the marker unless they read that named graph.
 * Limitation (as in most engines): a sub-SELECT is evaluated before the
 * join and therefore does not see $this.
 */

const SH = "http://www.w3.org/ns/shacl#";
const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const RDFS = "http://www.w3.org/2000/01/rdf-schema#";
const OWL = "http://www.w3.org/2002/07/owl#";
const RDF_TYPE = RDF + "type";
const XSD_BOOLEAN = "http://www.w3.org/2001/XMLSchema#boolean";

const BIND_GRAPH = "urn:x-shacl:bind";
const BIND_SUBJECT = "urn:x-shacl:focus";
const BIND_PRED = "urn:x-shacl:";
const SHAPES_GRAPH = "urn:x-shacl:shapes-graph";
const PREBOUND = ["this", "currentShape", "shapesGraph"] as const;

export const SPARQL_CONSTRAINT_COMPONENT = SH + "SPARQLConstraintComponent";

// ---------------------------------------------------------------------------
// Graph helpers
// ---------------------------------------------------------------------------

function termKey(t: Term): string {
  if (t.termType === "Literal") {
    const l = t as Term & { language?: string; datatype?: { value: string } };
    return `L|${t.value}|${l.language ?? ""}|${l.datatype?.value ?? ""}`;
  }
  return `${t.termType[0]}|${t.value}`;
}

class GraphIndex {
  private bySP = new Map<string, Term[]>();
  private byPO = new Map<string, Term[]>();
  private byP = new Map<string, Quad[]>();
  constructor(quads: Quad[]) {
    for (const q of quads) {
      push(this.bySP, termKey(q.subject) + " " + q.predicate.value, q.object);
      push(this.byPO, q.predicate.value + " " + termKey(q.object), q.subject);
      push(this.byP, q.predicate.value, q);
    }
  }
  objects(s: Term, p: string): Term[] {
    return this.bySP.get(termKey(s) + " " + p) ?? [];
  }
  object(s: Term, p: string): Term | undefined {
    return this.objects(s, p)[0];
  }
  subjects(p: string, o: Term): Term[] {
    return this.byPO.get(p + " " + termKey(o)) ?? [];
  }
  withPredicate(p: string): Quad[] {
    return this.byP.get(p) ?? [];
  }
  list(head: Term | undefined): Term[] {
    const out: Term[] = [];
    const seen = new Set<string>();
    while (head && head.value !== RDF + "nil" && !seen.has(termKey(head))) {
      seen.add(termKey(head));
      const first = this.object(head, RDF + "first");
      if (first) out.push(first);
      head = this.object(head, RDF + "rest");
    }
    return out;
  }
}

function push<V>(m: Map<string, V[]>, k: string, v: V) {
  const arr = m.get(k);
  if (arr) arr.push(v);
  else m.set(k, [v]);
}

function uniqueTerms(terms: Iterable<Term>): Term[] {
  const m = new Map<string, Term>();
  for (const t of terms) m.set(termKey(t), t);
  return [...m.values()];
}

const isTrue = (t: Term | undefined) =>
  t?.termType === "Literal" && t.value === "true";

// ---------------------------------------------------------------------------
// Focus nodes (SHACL §2.1.3) — term-based, mirrors rdf-validate-shacl:
// subclass closure from the *data* graph, implicit class targets.
// ---------------------------------------------------------------------------

function makeFocusNodeSelector(shapes: GraphIndex, data: GraphIndex) {
  const instancesOf = (cls: Term): Term[] => {
    const out: Term[] = [];
    const seen = new Set<string>();
    const stack = [cls];
    while (stack.length) {
      const c = stack.pop()!;
      if (seen.has(termKey(c))) continue;
      seen.add(termKey(c));
      out.push(...data.subjects(RDF_TYPE, c));
      stack.push(...data.subjects(RDFS + "subClassOf", c));
    }
    return out;
  };

  const ownTargets = (shape: Term): Term[] => {
    const out: Term[] = [];
    for (const c of shapes.objects(shape, SH + "targetClass"))
      out.push(...instancesOf(c));
    out.push(...shapes.objects(shape, SH + "targetNode"));
    for (const p of shapes.objects(shape, SH + "targetSubjectsOf"))
      out.push(...data.withPredicate(p.value).map((q) => q.subject));
    for (const p of shapes.objects(shape, SH + "targetObjectsOf"))
      out.push(...data.withPredicate(p.value).map((q) => q.object));
    const types = shapes.objects(shape, RDF_TYPE).map((t) => t.value);
    if (types.includes(RDFS + "Class") || types.includes(OWL + "Class"))
      out.push(...instancesOf(shape));
    return out;
  };

  // A property shape with sh:sparql usually has no target of its own: its
  // focus nodes are those of the node shape(s) that reference it via
  // sh:property (SHACL §5.3.1: $this is the focus node, not a value node).
  const cache = new Map<string, Term[]>();
  const focusNodes = (shape: Term, depth = 0): Term[] => {
    const key = termKey(shape);
    const hit = cache.get(key);
    if (hit) return hit;
    if (depth > 8) return [];
    const nodes = [...ownTargets(shape)];
    for (const parent of shapes.subjects(SH + "property", shape)) {
      if (!isTrue(shapes.object(parent, SH + "deactivated")))
        nodes.push(...focusNodes(parent, depth + 1));
    }
    const result = uniqueTerms(nodes);
    cache.set(key, result);
    return result;
  };
  return focusNodes;
}

// ---------------------------------------------------------------------------
// SHACL property path -> SPARQL property path (for $PATH, §5.3.1)
// ---------------------------------------------------------------------------

function iri(t: Term): string {
  return `<${t.value}>`;
}

function sparqlPathFor(path: Term, shapes: GraphIndex): string | undefined {
  if (path.termType === "NamedNode") return iri(path);
  if (path.termType !== "BlankNode") return undefined;
  const sub = (p: Term | undefined) =>
    p ? sparqlPathFor(p, shapes) : undefined;
  if (shapes.object(path, RDF + "first")) {
    const parts = shapes.list(path).map((p) => sparqlPathFor(p, shapes));
    return parts.every(Boolean) && parts.length
      ? `(${parts.join(" / ")})`
      : undefined;
  }
  const alt = shapes.object(path, SH + "alternativePath");
  if (alt) {
    const parts = shapes.list(alt).map((p) => sparqlPathFor(p, shapes));
    return parts.every(Boolean) && parts.length
      ? `(${parts.join(" | ")})`
      : undefined;
  }
  const unary: Array<[string, (s: string) => string]> = [
    [SH + "inversePath", (s) => `^(${s})`],
    [SH + "zeroOrMorePath", (s) => `(${s})*`],
    [SH + "oneOrMorePath", (s) => `(${s})+`],
    [SH + "zeroOrOnePath", (s) => `(${s})?`],
  ];
  for (const [pred, wrap] of unary) {
    const inner = sub(shapes.object(path, pred));
    if (inner) return wrap(inner);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Query rewriting
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex -- SPARQL IRIREF excludes U+0000–U+0020 by grammar
const IRIREF = /^<[^<>"{}|^`\\\u0000- ]*>/;

/**
 * Index of the `{` opening the query's top-level WHERE group: the first
 * `{` outside strings, IRIs, comments and parentheses (SELECT-clause
 * expressions — the only place a `{` could come earlier, via EXISTS — are
 * always parenthesised). Returns -1 if there is none.
 */
export function findWhereBrace(query: string): number {
  let depth = 0;
  for (let i = 0; i < query.length; i++) {
    const c = query[i];
    if (c === "#") {
      const nl = query.indexOf("\n", i);
      if (nl < 0) return -1;
      i = nl;
    } else if (c === '"' || c === "'") {
      const long = query.startsWith(c.repeat(3), i);
      const end = long ? c.repeat(3) : c;
      let j = i + end.length;
      while (j < query.length && !query.startsWith(end, j))
        j += query[j] === "\\" ? 2 : 1;
      i = j + end.length - 1;
    } else if (c === "<") {
      const m = IRIREF.exec(query.slice(i));
      if (m) i += m[0].length - 1;
    } else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === "{" && depth === 0) return i;
  }
  return -1;
}

function matchingBrace(query: string, open: number): number {
  let depth = 0;
  for (let i = open; i < query.length; i++) {
    const c = query[i];
    if (c === "#") {
      const nl = query.indexOf("\n", i);
      if (nl < 0) return -1;
      i = nl;
    } else if (c === '"' || c === "'") {
      const long = query.startsWith(c.repeat(3), i);
      const end = long ? c.repeat(3) : c;
      let j = i + end.length;
      while (j < query.length && !query.startsWith(end, j))
        j += query[j] === "\\" ? 2 : 1;
      i = j + end.length - 1;
    } else if (c === "<") {
      const m = IRIREF.exec(query.slice(i));
      if (m) i += m[0].length - 1;
    } else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

/** Which of $this / $currentShape / $shapesGraph the query mentions. */
export function prebindableVariables(
  query: string,
): Array<(typeof PREBOUND)[number]> {
  return PREBOUND.filter((v) => new RegExp(`[?$]${v}(?![\\w])`).test(query));
}

/**
 * Inserts the marker-graph pattern that pre-binds the given variables as
 * the first element of the WHERE group (see the module comment). If the
 * WHERE group is itself a sub-SELECT, wraps it instead.
 */
export function injectPrebinding(
  query: string,
  variables: readonly string[],
): string {
  if (variables.length === 0) return query;
  const open = findWhereBrace(query);
  if (open < 0) throw new Error("query has no WHERE clause");
  const pattern =
    `GRAPH <${BIND_GRAPH}> { <${BIND_SUBJECT}> ` +
    variables.map((v) => `<${BIND_PRED}${v}> ?${v}`).join(" ; ") +
    " . } ";
  const rest = query.slice(open + 1);
  if (/^\s*select\b/i.test(rest)) {
    const close = matchingBrace(query, open);
    if (close < 0) throw new Error("unbalanced braces in query");
    return (
      query.slice(0, open + 1) +
      " " +
      pattern +
      "{" +
      query.slice(open + 1, close) +
      "} " +
      query.slice(close)
    );
  }
  return query.slice(0, open + 1) + " " + pattern + rest;
}

// ---------------------------------------------------------------------------
// Constraint extraction
// ---------------------------------------------------------------------------

export interface SparqlConstraintDef {
  shape: Term;
  constraint: Term;
  /** sh:name of the constraint, else of the shape — for warnings. */
  name: string;
  query: string;
  messages: Term[];
  severity: Severity;
  /** sh:path of the shape (property shapes only). */
  path?: Term;
}

function severityOf(t: Term | undefined): Severity | undefined {
  if (!t) return undefined;
  if (t.value === SH + "Warning") return "Warning";
  if (t.value === SH + "Info") return "Info";
  if (t.value === SH + "Violation") return "Violation";
  return undefined;
}

function prefixDeclarations(constraint: Term, shapes: GraphIndex): string {
  const lines = new Map<string, string>();
  for (const ontology of shapes.objects(constraint, SH + "prefixes")) {
    for (const decl of shapes.objects(ontology, SH + "declare")) {
      const prefix = shapes.object(decl, SH + "prefix")?.value;
      const ns = shapes.object(decl, SH + "namespace")?.value;
      if (prefix !== undefined && ns)
        lines.set(prefix, `PREFIX ${prefix}: <${ns}>`);
    }
  }
  return [...lines.values()].join("\n");
}

export function extractSparqlConstraints(
  shapeQuads: Quad[],
  shapes = new GraphIndex(shapeQuads),
): { constraints: SparqlConstraintDef[]; warnings: string[] } {
  const constraints: SparqlConstraintDef[] = [];
  const warnings: string[] = [];
  for (const q of shapes.withPredicate(SH + "sparql")) {
    const shape = q.subject;
    const constraint = q.object;
    if (
      isTrue(shapes.object(shape, SH + "deactivated")) ||
      isTrue(shapes.object(constraint, SH + "deactivated"))
    )
      continue;
    const name =
      shapes.object(constraint, SH + "name")?.value ??
      shapes.object(shape, SH + "name")?.value ??
      shape.value;
    const select = shapes.object(constraint, SH + "select")?.value;
    if (!select) {
      warnings.push(
        `${label({ name, shape })} has no sh:select query and was skipped.`,
      );
      continue;
    }
    const path = shapes.object(shape, SH + "path");
    let query = select;
    if (/\$PATH(?![\w])/.test(query)) {
      const sparqlPath = path ? sparqlPathFor(path, shapes) : undefined;
      if (!sparqlPath) {
        warnings.push(
          `${label({ name, shape })} uses $PATH, but the shape has no (supported) sh:path; skipped.`,
        );
        continue;
      }
      query = query.replace(/\$PATH(?![\w])/g, sparqlPath);
    }
    const prefixes = prefixDeclarations(constraint, shapes);
    constraints.push({
      shape,
      constraint,
      name,
      query: prefixes ? `${prefixes}\n${query}` : query,
      messages: shapes.objects(constraint, SH + "message"),
      severity:
        severityOf(shapes.object(constraint, SH + "severity")) ??
        severityOf(shapes.object(shape, SH + "severity")) ??
        "Violation",
      path,
    });
  }
  return { constraints, warnings };
}

export function hasSparqlConstraints(shapeQuads: Quad[]): boolean {
  return shapeQuads.some((q) => q.predicate.value === SH + "sparql");
}

// ---------------------------------------------------------------------------
// Oxigraph
// ---------------------------------------------------------------------------

interface OxTerm {
  termType: string;
  value: string;
  language?: string;
  datatype?: { value: string };
}
interface OxStore {
  add(q: unknown): void;
  delete(q: unknown): void;
  query(
    q: string,
    options?: Record<string, unknown>,
  ): boolean | Map<string, OxTerm>[] | unknown;
}
interface OxModule {
  Store: new () => OxStore;
  namedNode(v: string): unknown;
  blankNode(v: string): unknown;
  literal(v: string, langOrDatatype?: unknown): unknown;
  quad(s: unknown, p: unknown, o: unknown, g?: unknown): unknown;
  defaultGraph(): unknown;
}

let oxigraphPromise: Promise<OxModule> | undefined;

/**
 * In the browser the package resolves to its "web" build, whose default
 * export initialises the WebAssembly module (fetching the .wasm asset
 * Vite emitted); in Node (tests) it resolves to the self-initialising
 * "node" build.
 */
export function loadOxigraph(): Promise<OxModule> {
  oxigraphPromise ??= (async () => {
    const mod = (await import("oxigraph")) as unknown as OxModule & {
      default?: unknown;
    };
    if (typeof mod.default === "function")
      await (mod.default as () => Promise<unknown>)();
    const api = (
      typeof mod.Store === "function" ? mod : (mod.default as OxModule)
    ) as OxModule;
    return api;
  })();
  oxigraphPromise.catch(() => (oxigraphPromise = undefined));
  return oxigraphPromise;
}

// Blank-node ids of the data and shapes graphs are prefixed so they can't
// collide inside the one store (both may come from JSON-LD: _:b0, _:b1, …).
const DATA_BNODE = "d";
const SHAPES_BNODE = "s";

function toOx(ox: OxModule, t: Term, bnodePrefix: string): unknown {
  switch (t.termType) {
    case "NamedNode":
      return ox.namedNode(t.value);
    case "BlankNode":
      return ox.blankNode(
        bnodePrefix + t.value.replace(/[^A-Za-z0-9_-]/g, "_"),
      );
    case "Literal": {
      const l = t as Term & { language?: string; datatype?: { value: string } };
      return l.language
        ? ox.literal(t.value, l.language)
        : ox.literal(t.value, ox.namedNode(l.datatype!.value));
    }
    default:
      return ox.defaultGraph();
  }
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

function label(c: { name: string; shape: Term }): string {
  return c.name === c.shape.value
    ? `SHACL-SPARQL constraint on shape "${c.shape.value}"`
    : `SHACL-SPARQL constraint "${c.name}" on shape "${c.shape.value}"`;
}

/** Prefixes a query uses but does not declare — the most common reason a published sh:select won't run. */
function undeclaredPrefixes(query: string): string[] {
  const declared = new Set(
    [...query.matchAll(/PREFIX\s+([A-Za-z][\w.-]*)?:/gi)].map(
      (m) => m[1] ?? "",
    ),
  );
  const body = query
    // eslint-disable-next-line no-control-regex -- SPARQL IRIREF excludes U+0000–U+0020 by grammar
    .replace(/<[^<>"{}|^`\\\u0000-\u0020]*>/g, " ")
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, " ")
    .replace(/PREFIX\s+[A-Za-z][\w.-]*:/gi, " ");
  const used = [
    ...body.matchAll(/(?<![\w:?$<])([A-Za-z][\w-]*):(?=[A-Za-z_])/g),
  ].map((m) => m[1]);
  return [...new Set(used)].filter(
    (p) => !declared.has(p) && !/^(urn|https?|ni|geo)$/i.test(p),
  );
}

function explainQueryError(err: unknown, query: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/prefix not found/i.test(raw)) {
    const missing = undeclaredPrefixes(query);
    if (missing.length)
      return `the query uses undeclared prefix(es) ${missing.map((p) => `"${p}:"`).join(", ")} — declare them via sh:prefixes / sh:declare`;
  }
  return raw.length > 300 ? raw.slice(0, 300) + "…" : raw;
}

export interface SparqlEvaluation {
  results: ValidationResultItem[];
  warnings: string[];
  /** Constraints that were run (not skipped). */
  constraintCount: number;
  /** Total (constraint, focus node) query executions. */
  executions: number;
}

export interface SparqlEvaluationOptions {
  /** Preferred message languages, most preferred first (e.g. ["de", "en"]). */
  languages?: string[];
}

export async function evaluateSparqlConstraints(
  shapeQuads: Quad[],
  dataQuads: Quad[],
  options: SparqlEvaluationOptions = {},
): Promise<SparqlEvaluation> {
  const shapes = new GraphIndex(shapeQuads);
  const { constraints, warnings } = extractSparqlConstraints(
    shapeQuads,
    shapes,
  );
  const out: SparqlEvaluation = {
    results: [],
    warnings,
    constraintCount: 0,
    executions: 0,
  };
  if (constraints.length === 0) return out;

  let ox: OxModule;
  try {
    ox = await loadOxigraph();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    for (const c of constraints)
      warnings.push(
        `${label(c)} was skipped: the SPARQL engine could not be loaded (${reason}).`,
      );
    return out;
  }

  // Data -> default graph. Shapes -> own named graph (only read via $shapesGraph).
  const store = new ox.Store();
  const dg = ox.defaultGraph();
  for (const q of dataQuads)
    store.add(
      ox.quad(
        toOx(ox, q.subject, DATA_BNODE),
        toOx(ox, q.predicate, ""),
        toOx(ox, q.object, DATA_BNODE),
        dg,
      ),
    );
  const needsShapesGraph = constraints.some((c) =>
    /[?$](shapesGraph|currentShape)(?![\w])/.test(c.query),
  );
  if (needsShapesGraph) {
    const sg = ox.namedNode(SHAPES_GRAPH);
    for (const q of shapeQuads)
      store.add(
        ox.quad(
          toOx(ox, q.subject, SHAPES_BNODE),
          toOx(ox, q.predicate, ""),
          toOx(ox, q.object, SHAPES_BNODE),
          sg,
        ),
      );
  }

  // Map store terms back to the caller's terms (blank-node ids).
  const fromOx = (t: OxTerm | undefined): string | undefined => {
    if (!t) return undefined;
    if (t.termType === "BlankNode")
      return t.value.startsWith(DATA_BNODE) || t.value.startsWith(SHAPES_BNODE)
        ? t.value.slice(1)
        : t.value;
    return t.value;
  };

  const focusNodesOf = makeFocusNodeSelector(shapes, new GraphIndex(dataQuads));
  const bindGraph = ox.namedNode(BIND_GRAPH);
  const bindSubject = ox.namedNode(BIND_SUBJECT);

  for (const c of constraints) {
    const focusNodes = focusNodesOf(c.shape);
    const vars = prebindableVariables(c.query);
    let query: string;
    try {
      query = injectPrebinding(
        c.query,
        vars.includes("this") ? vars : ["this", ...vars],
      );
    } catch (err) {
      warnings.push(`${label(c)} was skipped: ${(err as Error).message}.`);
      continue;
    }
    // Dry run with the binding graph empty (the pre-binding pattern then
    // matches nothing, so this is cheap): surfaces a broken query — syntax
    // error, undeclared prefix — even when the shape selects no focus node
    // in this data, instead of it passing unnoticed until some data does.
    try {
      store.query(query);
    } catch (err) {
      warnings.push(
        `${label(c)} could not be evaluated: ${explainQueryError(err, c.query)}`,
      );
      continue;
    }
    out.constraintCount++;
    const isPropertyShape = Boolean(c.path);
    const shapePath =
      c.path?.termType === "NamedNode"
        ? c.path.value
        : c.path
          ? sparqlPathFor(c.path, shapes)
          : undefined;

    for (const focus of focusNodes) {
      const markers = [
        ox.quad(
          bindSubject,
          ox.namedNode(BIND_PRED + "this"),
          toOx(ox, focus, DATA_BNODE),
          bindGraph,
        ),
        ox.quad(
          bindSubject,
          ox.namedNode(BIND_PRED + "currentShape"),
          toOx(ox, c.shape, SHAPES_BNODE),
          bindGraph,
        ),
        ox.quad(
          bindSubject,
          ox.namedNode(BIND_PRED + "shapesGraph"),
          ox.namedNode(SHAPES_GRAPH),
          bindGraph,
        ),
      ];
      for (const m of markers) store.add(m);
      let solutions: Map<string, OxTerm>[];
      try {
        const r = store.query(query);
        solutions = Array.isArray(r) ? (r as Map<string, OxTerm>[]) : [];
      } catch (err) {
        warnings.push(
          `${label(c)} could not be evaluated: ${explainQueryError(err, c.query)}`,
        );
        for (const m of markers) store.delete(m);
        out.constraintCount--;
        break;
      } finally {
        out.executions++;
      }
      for (const m of markers) store.delete(m);

      for (const sol of solutions) {
        const failure = sol.get("failure");
        if (
          failure &&
          failure.value === "true" &&
          failure.datatype?.value === XSD_BOOLEAN
        ) {
          warnings.push(
            `${label(c)} reported a failure (?failure) for focus node ${focus.value}.`,
          );
          continue;
        }
        const display = (name: string): string | undefined => {
          if (name === "this") return focus.value;
          if (name === "currentShape") return c.shape.value;
          return fromOx(sol.get(name));
        };
        const template =
          sol.get("message")?.value ??
          pickMessage(c.messages, options.languages);
        const message = (template ?? "").replace(
          /\{[?$]([A-Za-z_][\w]*)\}/g,
          (all, v: string) => display(v) ?? all,
        );
        const pathBinding = sol.get("path");
        out.results.push({
          message,
          severity: c.severity,
          focusNode: focus.value, // $this is pre-bound to the focus node
          path:
            pathBinding?.termType === "NamedNode"
              ? pathBinding.value
              : shapePath,
          sourceShape: c.shape.value,
          sourceConstraintComponent: SPARQL_CONSTRAINT_COMPONENT,
          value:
            fromOx(sol.get("value")) ??
            (isPropertyShape ? undefined : focus.value),
        });
      }
    }
  }
  return out;
}
