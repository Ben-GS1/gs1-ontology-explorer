import type { DomainEntry, VocabTerm } from "@/types/registry";
import { localizeTerm } from "@/lib/localized";
import { resolveTypeDefinitionUrl } from "@/lib/vocabLinks";
import { RESOLVER_HOST } from "@/config/env";

/**
 * Turns a domain's parsed VocabTerm[] into a node/edge model for the
 * "semantic web" graph viewer (see OntologyGraphPage). Kept free of any
 * rendering library so it can be unit-tested and reused — the page maps
 * this model onto Cytoscape elements 1:1.
 *
 * Visual vocabulary loosely follows VOWL (the Visual Notation for OWL
 * Ontologies): classes are circles, properties are labelled connectors
 * (or small nodes, see `propertiesAsEdges`), datatypes/literals are
 * rectangles, external terms are drawn dashed. Every element that
 * corresponds to a term of this domain carries `termLocalName`, which the
 * page uses to open the existing term detail view on click.
 */

export type GraphNodeKind =
  | "class"
  | "property"
  | "scheme"
  | "concept"
  | "individual"
  | "datatype"
  | "external";

export type GraphEdgeKind =
  | "subClassOf"
  | "subPropertyOf"
  | "domain"
  | "range"
  | "property"
  | "instanceOf"
  | "inScheme"
  | "broader"
  | "narrower"
  | "related"
  | "equivalent"
  | "seeAlso"
  | "usedWithLinkType";

export interface GraphNode {
  id: string;
  label: string;
  kind: GraphNodeKind;
  /** Full IRI (or CURIE, where the source document's prefix couldn't be expanded). */
  iri: string;
  /** Set for terms of the domain being viewed — opens TermPage on click. */
  termLocalName?: string;
  /** Set for terms of *another* known domain (e.g. a disco: term referenced from rail). */
  otherDomain?: { slug: string; localName: string };
  /** External documentation page, for terms outside the registry. */
  externalUrl?: string;
  description?: string;
  /** Short, human type hint shown in the tooltip ("owl:Class", "skos:Concept", …). */
  typeHint?: string;
  deprecated?: boolean;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: GraphEdgeKind;
  /** Only for kind "property" (property drawn as an edge from its domain to its range). */
  label?: string;
  /** The property term behind a "property" edge — opens its TermPage on click. */
  termLocalName?: string;
  description?: string;
}

export interface OntologyGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface BuildGraphOptions {
  /** Draw properties that have both a domain and a range as labelled edges (VOWL style) instead of as nodes. */
  propertiesAsEdges?: boolean;
  /** Include SKOS concepts and other individuals (code list values). Can be hundreds of nodes. */
  includeIndividuals?: boolean;
  /** Include terms that are referenced but not defined in this domain (gs1:, schema:, xsd:, …). */
  includeExternal?: boolean;
  /** Include rdfs:seeAlso / sai:usedWithLinkType annotation links. */
  includeAnnotations?: boolean;
  /** Preferred content languages for labels/descriptions. */
  languages?: readonly string[];
  /** Every domain in the manifest — lets references into a sibling domain link to that domain's term page. */
  knownDomains?: Pick<DomainEntry, "slug">[];
}

const NS: Record<string, string> = {
  rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  rdfs: "http://www.w3.org/2000/01/rdf-schema#",
  owl: "http://www.w3.org/2002/07/owl#",
  skos: "http://www.w3.org/2004/02/skos/core#",
  xsd: "http://www.w3.org/2001/XMLSchema#",
  schema: "https://schema.org/",
  gs1: "https://ref.gs1.org/voc/",
};

/** Expanded IRI -> CURIE for the well-known namespaces above; anything else is returned unchanged. */
export function compactIri(iri: string): string {
  for (const [prefix, base] of Object.entries(NS)) {
    if (iri.startsWith(base) && iri.length > base.length) return `${prefix}:${iri.slice(base.length)}`;
  }
  if (iri.startsWith("http://schema.org/")) return `schema:${iri.slice("http://schema.org/".length)}`;
  if (iri.startsWith("https://gs1.org/voc/")) return `gs1:${iri.slice("https://gs1.org/voc/".length)}`;
  return iri;
}

/** Same as compactIri, but also normalises un-expanded CURIEs; used as the node identity so "xsd:string" and its expanded IRI become one node. */
function canonicalId(iri: string): string {
  return compactIri(iri);
}

function localNameOf(iri: string): string {
  const cut = Math.max(iri.lastIndexOf("#"), iri.lastIndexOf("/"));
  if (cut >= 0 && cut < iri.length - 1) return iri.slice(cut + 1);
  const colon = iri.lastIndexOf(":");
  return colon >= 0 ? iri.slice(colon + 1) : iri;
}

const CLASS_TYPES = new Set(["owl:Class", "rdfs:Class", "rdf:Class", "rdfs:Datatype"]);
const PROPERTY_TYPES = new Set([
  "rdf:Property",
  "owl:ObjectProperty",
  "owl:DatatypeProperty",
  "owl:AnnotationProperty",
  "owl:FunctionalProperty",
  "owl:InverseFunctionalProperty",
  "owl:TransitiveProperty",
  "owl:SymmetricProperty",
]);
const SCHEME_TYPES = new Set(["skos:ConceptScheme", "skos:Collection"]);
const CONCEPT_TYPES = new Set(["skos:Concept"]);
/** Types that say nothing about *which* class an individual belongs to, so no instanceOf edge is drawn for them. */
const GENERIC_TYPES = new Set([
  ...CLASS_TYPES,
  ...PROPERTY_TYPES,
  ...SCHEME_TYPES,
  ...CONCEPT_TYPES,
  "owl:NamedIndividual",
  "owl:Thing",
  "rdfs:Resource",
]);

export function classifyTerm(term: Pick<VocabTerm, "types">): GraphNodeKind {
  const types = term.types.map(compactIri);
  if (types.some((t) => PROPERTY_TYPES.has(t))) return "property";
  if (types.some((t) => CLASS_TYPES.has(t))) return "class";
  if (types.some((t) => SCHEME_TYPES.has(t))) return "scheme";
  if (types.some((t) => CONCEPT_TYPES.has(t))) return "concept";
  return "individual";
}

function isDatatypeIri(iri: string): boolean {
  const c = compactIri(iri);
  return c.startsWith("xsd:") || c === "rdf:langString" || c === "rdfs:Literal" || c === "rdf:HTML" || c === "rdf:JSON";
}

/** Primary, human-facing type of a term for the tooltip — prefers the most specific known type. */
function typeHintOf(term: VocabTerm): string | undefined {
  const types = term.types.map(compactIri);
  const preferred = ["owl:ObjectProperty", "owl:DatatypeProperty", "owl:AnnotationProperty", "owl:Class", "skos:ConceptScheme", "skos:Concept"];
  for (const p of preferred) if (types.includes(p)) return p;
  return types[0];
}

/** Resolves an IRI pointing into *another* domain of the registry (https://ref.gs1.ch/voc/{slug}/{term}) to that domain's term route. */
function otherDomainOf(
  iri: string,
  currentSlug: string,
  knownDomains: Pick<DomainEntry, "slug">[]
): { slug: string; localName: string } | undefined {
  const bases = Array.from(new Set([RESOLVER_HOST.replace(/\/$/, ""), "https://ref.gs1.ch/voc"]));
  for (const base of bases) {
    if (!iri.startsWith(`${base}/`)) continue;
    const [slug, ...rest] = iri.slice(base.length + 1).split("/");
    const localName = rest.join("/").split("#").pop();
    if (slug && slug !== currentSlug && localName && knownDomains.some((d) => d.slug === slug)) {
      return { slug, localName };
    }
  }
  return undefined;
}

export function buildOntologyGraph(terms: VocabTerm[], options: BuildGraphOptions = {}): OntologyGraph {
  const {
    propertiesAsEdges = false,
    includeIndividuals = false,
    includeExternal = true,
    includeAnnotations = false,
    languages = ["en"],
    knownDomains = [],
  } = options;

  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const currentSlug = terms[0]?.domainSlug ?? "";

  // 1. Every term of the domain, classified.
  const termById = new Map<string, VocabTerm>();
  const kindById = new Map<string, GraphNodeKind>();
  for (const term of terms) {
    const id = canonicalId(term.id);
    termById.set(id, term);
    kindById.set(id, classifyTerm(term));
  }

  const isVisibleTermKind = (kind: GraphNodeKind) =>
    includeIndividuals || (kind !== "concept" && kind !== "individual");

  // Properties that collapse into a single labelled domain→range edge.
  const collapsed = new Set<string>();
  if (propertiesAsEdges) {
    for (const [id, term] of termById) {
      if (kindById.get(id) !== "property") continue;
      if (term.relations["rdfs:domain"]?.length && term.relations["rdfs:range"]?.length) collapsed.add(id);
    }
  }

  for (const [id, term] of termById) {
    const kind = kindById.get(id) as GraphNodeKind;
    if (!isVisibleTermKind(kind) || collapsed.has(id)) continue;
    const { label, description } = localizeTerm(term, languages);
    nodes.set(id, {
      id,
      label: label.text,
      kind,
      iri: term.id,
      termLocalName: term.localName,
      description: description?.text,
      typeHint: typeHintOf(term),
      deprecated: term.termStatus === "deprecated",
    });
  }

  /**
   * Returns the node id an edge should point at, creating an external or
   * datatype node on demand — or undefined if that target is filtered out.
   * `ownerId` scopes datatype nodes per property, so every property gets
   * its own small "xsd:string" box instead of one giant hub (as VOWL does).
   */
  const ensureTarget = (rawIri: string, ownerId?: string): string | undefined => {
    const id = canonicalId(rawIri);
    if (termById.has(id)) {
      return nodes.has(id) ? id : undefined;
    }
    if (isDatatypeIri(rawIri)) {
      const dtId = ownerId ? `${ownerId}::${id}` : id;
      if (!nodes.has(dtId)) {
        nodes.set(dtId, { id: dtId, label: compactIri(rawIri), kind: "datatype", iri: rawIri, typeHint: "rdfs:Datatype", externalUrl: resolveTypeDefinitionUrl(id) });
      }
      return dtId;
    }
    if (!includeExternal) return undefined;
    if (!nodes.has(id)) {
      const other = otherDomainOf(rawIri, currentSlug, knownDomains);
      const compact = compactIri(rawIri);
      nodes.set(id, {
        id,
        label: compact.includes("://") ? localNameOf(compact) : compact,
        kind: "external",
        iri: rawIri,
        otherDomain: other,
        externalUrl: other ? undefined : resolveTypeDefinitionUrl(id) ?? (/^https?:\/\//.test(rawIri) ? rawIri : undefined),
        typeHint: other ? `${other.slug}:${other.localName}` : undefined,
      });
    }
    return id;
  };

  const addEdge = (source: string | undefined, target: string | undefined, kind: GraphEdgeKind, extra: Partial<GraphEdge> = {}) => {
    if (!source || !target || source === target) return;
    const id = `${kind}|${source}|${target}|${extra.termLocalName ?? ""}`;
    if (!edges.has(id)) edges.set(id, { id, source, target, kind, ...extra });
  };

  // 2. Relations.
  for (const [id, term] of termById) {
    const kind = kindById.get(id) as GraphNodeKind;
    const rel = term.relations;

    if (collapsed.has(id)) {
      const { label, description } = localizeTerm(term, languages);
      for (const d of rel["rdfs:domain"] ?? []) {
        for (const r of rel["rdfs:range"] ?? []) {
          addEdge(ensureTarget(d), ensureTarget(r, id), "property", {
            label: label.text,
            termLocalName: term.localName,
            description: description?.text,
          });
        }
      }
      // A collapsed property's own super-properties etc. have no node to hang off — skip them.
      continue;
    }
    if (!nodes.has(id)) continue;

    for (const target of rel["rdfs:subClassOf"] ?? []) addEdge(id, ensureTarget(target), "subClassOf");
    for (const target of rel["rdfs:subPropertyOf"] ?? []) addEdge(id, ensureTarget(target), "subPropertyOf");
    if (kind === "property") {
      for (const target of rel["rdfs:domain"] ?? []) addEdge(ensureTarget(target), id, "domain");
      for (const target of rel["rdfs:range"] ?? []) addEdge(id, ensureTarget(target, id), "range");
    }
    for (const key of ["owl:equivalentClass", "owl:equivalentProperty"]) {
      for (const target of rel[key] ?? []) addEdge(id, ensureTarget(target), "equivalent");
    }
    for (const target of rel["skos:inScheme"] ?? []) addEdge(id, ensureTarget(target), "inScheme");
    for (const target of rel["skos:broader"] ?? []) addEdge(id, ensureTarget(target), "broader");
    for (const target of rel["skos:narrower"] ?? []) addEdge(id, ensureTarget(target), "narrower");
    for (const target of rel["skos:related"] ?? []) addEdge(id, ensureTarget(target), "related");

    if (kind === "concept" || kind === "individual") {
      for (const ty of term.types) {
        if (GENERIC_TYPES.has(compactIri(ty))) continue;
        addEdge(id, ensureTarget(ty), "instanceOf");
      }
    }

    if (includeAnnotations) {
      for (const target of rel["rdfs:seeAlso"] ?? []) addEdge(id, ensureTarget(target), "seeAlso");
      for (const target of rel["sai:usedWithLinkType"] ?? []) addEdge(id, ensureTarget(target), "usedWithLinkType");
    }
  }

  return { nodes: Array.from(nodes.values()), edges: Array.from(edges.values()) };
}
