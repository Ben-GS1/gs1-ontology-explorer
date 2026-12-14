import { DataFactory, Store, type Quad, type Term } from "n3";

/**
 * Turtle rendering of individual shapes, for showing "the shape that
 * produced this result" next to a validation result.
 *
 * A shape is printed as its concise bounded description: its own triples,
 * with every blank node it points to (property shapes, sh:or/sh:in lists,
 * nested sh:not / sh:node shapes) inlined as [ … ] or ( … ). Merged
 * shapes graphs have lost their original @prefix declarations, so IRIs
 * are compacted with the well-known prefixes below and only the prefixes
 * actually used are declared — the snippet is valid, pasteable Turtle.
 */

const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const SH = "http://www.w3.org/ns/shacl#";
const XSD = "http://www.w3.org/2001/XMLSchema#";

export const SHAPE_SOURCE_PREFIXES: Record<string, string> = {
  sh: SH,
  rdf: RDF,
  rdfs: "http://www.w3.org/2000/01/rdf-schema#",
  xsd: XSD,
  owl: "http://www.w3.org/2002/07/owl#",
  epcis: "https://ref.gs1.org/epcis/",
  cbv: "https://ref.gs1.org/cbv/",
  gs1: "https://gs1.org/voc/",
  gs1ref: "https://ref.gs1.org/voc/",
  rail: "https://ref.gs1.ch/voc/rail/",
  disco: "https://ref.gs1.ch/voc/disco/",
  // shape namespaces as declared in the published SHACL files (rail-shacl.ttl)
  railsh: "https://ref.gs1.ch/voc/rail/shacl#",
  discosh: "https://ref.gs1.ch/voc/disco/shacl#",
  dash: "http://datashapes.org/dash#",
  schema: "https://schema.org/",
  dcterms: "http://purl.org/dc/terms/",
};

const LOCAL_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const INDENT = "    ";

/** The shape term a result's sourceShape value refers to (IRI or blank node). */
export function shapeTermFor(store: Store, value: string): Term | undefined {
  const named = DataFactory.namedNode(value);
  if (store.countQuads(named, null, null, null) > 0) return named;
  const blank = DataFactory.blankNode(value);
  if (store.countQuads(blank, null, null, null) > 0) return blank;
  return undefined;
}

/** The node shape(s) holding a property shape via sh:property, if any. */
export function parentShapesOf(store: Store, shape: Term): Term[] {
  return store.getSubjects(DataFactory.namedNode(SH + "property"), shape, null);
}

class TurtleWriter {
  readonly used = new Set<string>();
  constructor(
    private readonly store: Store,
    private readonly prefixes: Record<string, string>
  ) {}

  iri(value: string): string {
    if (value === RDF + "type") return "a";
    let best: [string, string] | undefined;
    for (const [p, ns] of Object.entries(this.prefixes)) {
      if (value.startsWith(ns) && LOCAL_NAME.test(value.slice(ns.length)) && (!best || ns.length > best[1].length)) {
        best = [p, ns];
      }
    }
    if (!best) return `<${value}>`;
    this.used.add(best[0]);
    return `${best[0]}:${value.slice(best[1].length)}`;
  }

  literal(term: Term & { language?: string; datatype?: { value: string } }): string {
    const v = term.value;
    const dt = term.datatype?.value;
    if (dt === XSD + "integer" && /^[+-]?\d+$/.test(v)) return v;
    if (dt === XSD + "decimal" && /^[+-]?\d*\.\d+$/.test(v)) return v;
    if (dt === XSD + "boolean" && (v === "true" || v === "false")) return v;
    const quoted = v.includes("\n")
      ? `"""${v.replace(/\\/g, "\\\\").replace(/"""/g, '\\"\\"\\"')}"""`
      : `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    if (term.language) return `${quoted}@${term.language}`;
    if (dt && dt !== XSD + "string" && dt !== RDF + "langString") return `${quoted}^^${this.iri(dt)}`;
    return quoted;
  }

  /** rdf:List items starting at `node`, or undefined if it isn't a well-formed list. */
  private listItems(node: Term): Term[] | undefined {
    const items: Term[] = [];
    let cur = node;
    for (let guard = 0; guard < 1000; guard++) {
      if (cur.termType === "NamedNode" && cur.value === RDF + "nil") return items;
      if (cur.termType !== "BlankNode") return undefined;
      const first = this.store.getObjects(cur, DataFactory.namedNode(RDF + "first"), null);
      const rest = this.store.getObjects(cur, DataFactory.namedNode(RDF + "rest"), null);
      if (first.length !== 1 || rest.length !== 1) return undefined;
      items.push(first[0]);
      cur = rest[0];
    }
    return undefined;
  }

  object(term: Term, depth: number, path: Set<string>): string {
    if (term.termType === "Literal") return this.literal(term);
    if (term.termType === "NamedNode") return this.iri(term.value);
    if (term.termType === "BlankNode") {
      const list = this.listItems(term);
      if (list) return `( ${list.map((i) => this.object(i, depth, path)).join(" ")} )`;
      if (path.has(term.value)) return `_:${term.value}`; // cycle
      const body = this.predicateObjects(term, depth + 1, new Set(path).add(term.value));
      if (!body) return "[]";
      return `[\n${body}\n${INDENT.repeat(depth)}]`;
    }
    return `"${term.value}"`;
  }

  /** "pred obj , obj ;" lines for a subject, rdf:type first, then sh:path, then source order. */
  predicateObjects(subject: Term, depth: number, path: Set<string>): string {
    const quads = this.store.getQuads(subject, null, null, null);
    const byPredicate = new Map<string, Term[]>();
    for (const q of quads) {
      const list = byPredicate.get(q.predicate.value) ?? [];
      list.push(q.object);
      byPredicate.set(q.predicate.value, list);
    }
    const rank = (p: string) => (p === RDF + "type" ? 0 : p === SH + "path" ? 1 : 2);
    const predicates = [...byPredicate.keys()].sort((a, b) => rank(a) - rank(b));
    const pad = INDENT.repeat(depth);
    return predicates
      .map((p) => `${pad}${this.iri(p)} ${byPredicate.get(p)!.map((o) => this.object(o, depth, path)).join(" , ")}`)
      .join(" ;\n");
  }
}

/**
 * Turtle source of one shape. A blank-node property shape is printed as
 * `[] …` with a leading comment naming the node shape it belongs to.
 */
export function shapeToTurtle(
  store: Store,
  shape: Term,
  prefixes: Record<string, string> = SHAPE_SOURCE_PREFIXES
): string {
  const w = new TurtleWriter(store, prefixes);
  const body = w.predicateObjects(shape, 1, new Set([shape.value]));
  let header = "";
  let subject: string;
  if (shape.termType === "BlankNode") {
    subject = "[]";
    const parents = parentShapesOf(store, shape).filter((p) => p.termType === "NamedNode");
    if (parents.length > 0) header = `# sh:property of ${parents.map((p) => w.iri(p.value)).join(", ")}\n`;
  } else {
    subject = w.iri(shape.value);
  }
  const statement = `${header}${subject}\n${body} .`;
  const prefixLines = [...w.used]
    .sort()
    .map((p) => `@prefix ${p}: <${prefixes[p]}> .`)
    .join("\n");
  return prefixLines ? `${prefixLines}\n\n${statement}` : statement;
}

/** Store for repeated shapeToTurtle() / message lookups over one shapes graph. */
export function shapeStore(quads: Quad[]): Store {
  return new Store(quads);
}
