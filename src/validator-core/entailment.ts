import { DataFactory } from "n3";
import type { BlankNode, NamedNode, Quad } from "n3";

const { namedNode, quad } = DataFactory;

const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const RDFS_SUBCLASSOF = "http://www.w3.org/2000/01/rdf-schema#subClassOf";

/**
 * The minimal slice of an RDFS/OWL schema SHACL *targeting* depends on.
 * All values are full IRIs.
 */
export interface RdfsSchema {
  /** [subClass, superClass] pairs. */
  subClassOf: Array<[string, string]>;
  /** [property, rangeClass] pairs — only ranges that are named classes, never datatypes. */
  ranges: Array<[string, string]>;
  /**
   * [individual, class] pairs declared in the vocabulary — e.g. code-list
   * values like rail:typeWtms-WILD a rail:TypesWTMS. sh:class looks for
   * rdf:type in the *data* graph only, so without these a perfectly valid
   * code-list value always fails sh:class.
   */
  instanceOf?: Array<[string, string]>;
}

export const EMPTY_SCHEMA: RdfsSchema = { subClassOf: [], ranges: [], instanceOf: [] };

export function mergeSchemas(...schemas: RdfsSchema[]): RdfsSchema {
  const sub = new Map<string, [string, string]>();
  const rng = new Map<string, [string, string]>();
  const inst = new Map<string, [string, string]>();
  for (const s of schemas) {
    for (const p of s.subClassOf) sub.set(p.join(" "), p);
    for (const p of s.ranges) rng.set(p.join(" "), p);
    for (const p of s.instanceOf ?? []) inst.set(p.join(" "), p);
  }
  return { subClassOf: [...sub.values()], ranges: [...rng.values()], instanceOf: [...inst.values()] };
}

export interface EntailmentResult {
  /** rdfs:subClassOf triples plus inferred rdf:type triples — append to the data graph. */
  quads: Quad[];
  /** Number of rdf:type facts that were not already stated in the data. */
  inferredTypeCount: number;
}

/**
 * Why this exists: SHACL selects focus nodes by *explicit* rdf:type
 * (sh:targetClass) and by rdfs:subClassOf triples it finds in the *data
 * graph* — it performs no RDFS reasoning of its own. EPCIS 2.0 JSON-LD
 * breaks both assumptions:
 *
 *  - Events are typed with their concrete class (epcis:ObjectEvent, …),
 *    while shapes commonly target the abstract epcis:EPCISEvent. The
 *    hierarchy lives in the EPCIS ontology, never in instance data.
 *  - Nested structures — sensorMetadata, sensorReport, readPoint,
 *    bizLocation, quantity elements, … — carry no rdf:type at all. The
 *    EPCIS JSON-LD context makes them untyped nodes (inside sensorReport,
 *    "type" even maps to epcis:measurementType, so authors *cannot* type
 *    them). Their class is only implied by rdfs:range of the property
 *    that points to them.
 *
 * Without this step, shapes targeting epcis:EPCISEvent, epcis:SensorMetadata,
 * epcis:SensorReport, gs1:Place, … match zero nodes, and SHACL's "conforms"
 * is vacuously true no matter what the data contains.
 *
 * Likewise, sh:class on a code-list value (rail:typeWtms-WILD) needs the
 * vocabulary's own "rail:typeWtms-WILD a rail:TypesWTMS" in the data graph.
 *
 * This applies exactly two RDFS entailment rules, one step deep (no
 * fixpoint needed for range typing; the subclass closure is left to the
 * SHACL engine, which walks rdfs:subClassOf itself), plus the vocabulary's
 * declared individuals:
 *   rdfs9-ish: emit every schema subClassOf triple into the data graph
 *   rdfs3:     (s p o), p rdfs:range C, o is an IRI/blank node  ⇒  (o rdf:type C)
 *   import:    every schema instanceOf pair as (i rdf:type C)
 */
export function applyRdfsTyping(dataQuads: Quad[], schema: RdfsSchema): EntailmentResult {
  const out: Quad[] = [];
  const existing = new Set<string>();
  for (const q of dataQuads) {
    if (q.predicate.value === RDF_TYPE) existing.add(q.subject.value + " " + q.object.value);
    if (q.predicate.value === RDFS_SUBCLASSOF) existing.add("sc " + q.subject.value + " " + q.object.value);
  }

  for (const [sub, sup] of schema.subClassOf) {
    const key = "sc " + sub + " " + sup;
    if (existing.has(key)) continue;
    existing.add(key);
    out.push(quad(namedNode(sub), namedNode(RDFS_SUBCLASSOF), namedNode(sup)));
  }

  for (const [individual, cls] of schema.instanceOf ?? []) {
    const key = individual + " " + cls;
    if (existing.has(key)) continue;
    existing.add(key);
    out.push(quad(namedNode(individual), namedNode(RDF_TYPE), namedNode(cls)));
  }

  const rangesByProperty = new Map<string, string[]>();
  for (const [prop, cls] of schema.ranges) {
    if (!rangesByProperty.has(prop)) rangesByProperty.set(prop, []);
    rangesByProperty.get(prop)!.push(cls);
  }

  let inferredTypeCount = 0;
  for (const q of dataQuads) {
    const classes = rangesByProperty.get(q.predicate.value);
    if (!classes) continue;
    if (q.object.termType !== "NamedNode" && q.object.termType !== "BlankNode") continue;
    for (const cls of classes) {
      const key = q.object.value + " " + cls;
      if (existing.has(key)) continue;
      existing.add(key);
      out.push(quad(q.object as NamedNode | BlankNode, namedNode(RDF_TYPE), namedNode(cls)));
      inferredTypeCount++;
    }
  }

  return { quads: out, inferredTypeCount };
}
