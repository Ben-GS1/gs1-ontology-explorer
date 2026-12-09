import { Parser, type Quad, type Term } from "n3";
import type { LangMap, VocabTerm } from "@/types/registry";
import { EXTERNAL_VOCABULARIES, type ExternalVocabularySource } from "@/config/externalVocabularies";
import { normalizeLangTag, UNDETERMINED } from "@/lib/localized";
import { compactIri } from "@/lib/ontologyGraph";

/**
 * Loads an external vocabulary (schema.org, GS1 Web Vocabulary, EPCIS,
 * CBV — see config/externalVocabularies.ts) from Turtle into an index, and
 * answers "what belongs to this term?" for the graph viewer's
 * "load relations" feature.
 *
 * Terms come back as ordinary VocabTerm objects (ids compacted to CURIEs,
 * relations keyed like vocabParser's) so ontologyGraph can draw them with
 * exactly the same rules as the domain's own terms.
 */

const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const RDFS = "http://www.w3.org/2000/01/rdf-schema#";
const OWL = "http://www.w3.org/2002/07/owl#";
const SKOS = "http://www.w3.org/2004/02/skos/core#";
const SW = "http://www.w3.org/2003/06/sw-vocab-status/ns#";
const SCHEMA_NS = ["https://schema.org/", "http://schema.org/"];

/** Predicate IRI -> canonical relation key (as used in VocabTerm.relations). */
const RELATION_PREDICATES: Record<string, string> = {
  [`${RDFS}subClassOf`]: "rdfs:subClassOf",
  [`${RDFS}subPropertyOf`]: "rdfs:subPropertyOf",
  [`${RDFS}domain`]: "rdfs:domain",
  [`${RDFS}range`]: "rdfs:range",
  [`${OWL}equivalentClass`]: "owl:equivalentClass",
  [`${OWL}equivalentProperty`]: "owl:equivalentProperty",
  [`${SKOS}broader`]: "skos:broader",
  [`${SKOS}narrower`]: "skos:narrower",
  [`${SKOS}inScheme`]: "skos:inScheme",
  ...Object.fromEntries(
    SCHEMA_NS.flatMap((ns) => [
      [`${ns}domainIncludes`, "schema:domainIncludes"],
      [`${ns}rangeIncludes`, "schema:rangeIncludes"],
    ])
  ),
};
const LABEL_PREDICATES = new Set([`${RDFS}label`, `${SKOS}prefLabel`]);
const COMMENT_PREDICATES = new Set([`${RDFS}comment`, `${SKOS}definition`]);
const DEPRECATION_PREDICATES = new Set([`${OWL}deprecated`, ...SCHEMA_NS.map((ns) => `${ns}supersededBy`)]);
const DOMAIN_KEYS = ["rdfs:domain", "schema:domainIncludes"];

export interface ExternalVocabIndex {
  source: ExternalVocabularySource;
  terms: Map<string, VocabTerm>;
  /** class CURIE -> direct subclasses */
  subClasses: Map<string, string[]>;
  /** property CURIE -> direct subproperties */
  subProperties: Map<string, string[]>;
  /** class CURIE -> properties declaring it as (soft) domain */
  propertiesByDomain: Map<string, string[]>;
}

/** The configured source for a CURIE or IRI ("schema:CheckAction", "https://ref.gs1.org/epcis/SensorReport", …), if any. */
export function sourceFor(idOrIri: string): ExternalVocabularySource | undefined {
  const compact = toExternalCurie(idOrIri);
  const prefix = compact.includes("://") ? undefined : compact.split(":")[0];
  return EXTERNAL_VOCABULARIES.find((s) => s.prefix === prefix);
}

/**
 * Normalises what a user types (or a graph node id) to the CURIE form used
 * as index key: "https://schema.org/CheckAction", "schema:CheckAction" and
 * " schema:CheckAction " all become "schema:CheckAction".
 */
export function toExternalCurie(input: string): string {
  const value = input.trim();
  for (const s of EXTERNAL_VOCABULARIES) {
    for (const ns of s.namespaces) {
      if (value.startsWith(ns) && value.length > ns.length) return `${s.prefix}:${value.slice(ns.length)}`;
    }
  }
  return compactIri(value);
}

function addTo(map: Map<string, string[]>, key: string, value: string) {
  const list = map.get(key);
  if (!list) map.set(key, [value]);
  else if (!list.includes(value)) list.push(value);
}

function localNameOf(curie: string): string {
  const cut = Math.max(curie.lastIndexOf("#"), curie.lastIndexOf("/"), curie.lastIndexOf(":"));
  return cut >= 0 ? curie.slice(cut + 1) : curie;
}

/** schema.org comments use wiki links ("[[Observation]]") and Markdown links; show them as plain text. */
export function cleanMarkup(text: string): string {
  return text
    .replace(/\[\[([^\]]+)\]\]?/g, "$1") // tolerates schema.org typos like "[[value]"
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1")
    .replace(/\\n/g, "\n")
    .trim();
}

/** Parses a Turtle vocabulary into an index. Pure — exported for tests. */
export function parseExternalVocabulary(turtle: string, source: ExternalVocabularySource): ExternalVocabIndex {
  const quads: Quad[] = new Parser({ format: "text/turtle" }).parse(turtle);

  // Blank-node bookkeeping for owl:unionOf (… rdfs:domain [ owl:unionOf (A B) ]).
  const first = new Map<string, Term>();
  const rest = new Map<string, Term>();
  const unionOf = new Map<string, Term>();
  for (const q of quads) {
    if (q.subject.termType !== "BlankNode") continue;
    if (q.predicate.value === `${RDF}first`) first.set(q.subject.value, q.object);
    else if (q.predicate.value === `${RDF}rest`) rest.set(q.subject.value, q.object);
    else if (q.predicate.value === `${OWL}unionOf`) unionOf.set(q.subject.value, q.object);
  }
  const listMembers = (head: Term): string[] => {
    const out: string[] = [];
    let node: Term | undefined = head;
    let guard = 0;
    while (node && node.termType === "BlankNode" && guard++ < 500) {
      const item = first.get(node.value);
      if (item?.termType === "NamedNode") out.push(item.value);
      node = rest.get(node.value);
    }
    return out;
  };
  const objectIris = (object: Term): string[] => {
    if (object.termType === "NamedNode") return [object.value];
    if (object.termType === "BlankNode" && unionOf.has(object.value)) return listMembers(unionOf.get(object.value) as Term);
    return [];
  };

  interface Draft {
    iri: string;
    types: Set<string>;
    labels: Record<string, string[]>;
    comments: Record<string, string[]>;
    relations: Record<string, Set<string>>;
    deprecated: boolean;
  }
  const drafts = new Map<string, Draft>();
  const draftOf = (iri: string): Draft => {
    let d = drafts.get(iri);
    if (!d) {
      d = { iri, types: new Set(), labels: {}, comments: {}, relations: {}, deprecated: false };
      drafts.set(iri, d);
    }
    return d;
  };
  const inVocabulary = (iri: string) => source.namespaces.some((ns) => iri.startsWith(ns) && iri.length > ns.length);

  for (const q of quads) {
    if (q.subject.termType !== "NamedNode" || !inVocabulary(q.subject.value)) continue;
    const d = draftOf(q.subject.value);
    const p = q.predicate.value;
    if (p === `${RDF}type` && q.object.termType === "NamedNode") {
      d.types.add(toExternalCurie(q.object.value));
    } else if (LABEL_PREDICATES.has(p) && q.object.termType === "Literal") {
      const lang = normalizeLangTag(q.object.language) ?? UNDETERMINED;
      (d.labels[lang] ??= []).push(q.object.value);
    } else if (COMMENT_PREDICATES.has(p) && q.object.termType === "Literal") {
      const lang = normalizeLangTag(q.object.language) ?? UNDETERMINED;
      (d.comments[lang] ??= []).push(q.object.value);
    } else if (RELATION_PREDICATES[p]) {
      for (const iri of objectIris(q.object)) (d.relations[RELATION_PREDICATES[p]] ??= new Set()).add(toExternalCurie(iri));
    } else if (DEPRECATION_PREDICATES.has(p)) {
      d.deprecated ||= p !== `${OWL}deprecated` || q.object.value === "true";
    } else if (p === `${SW}term_status` && q.object.value === "deprecated") {
      d.deprecated = true;
    }
  }

  const index: ExternalVocabIndex = {
    source,
    terms: new Map(),
    subClasses: new Map(),
    subProperties: new Map(),
    propertiesByDomain: new Map(),
  };
  const firstOf = (m: Record<string, string[]>): LangMap =>
    Object.fromEntries(Object.entries(m).map(([lang, texts]) => [lang, cleanMarkup(texts[0])]));

  for (const d of drafts.values()) {
    if (d.types.size === 0 && Object.keys(d.relations).length === 0) continue; // only mentioned, never defined
    const id = toExternalCurie(d.iri);
    const labels = firstOf(d.labels);
    const descriptions = firstOf(d.comments);
    const relations = Object.fromEntries(Object.entries(d.relations).map(([k, v]) => [k, Array.from(v)]));
    const localName = localNameOf(id);
    index.terms.set(id, {
      id: d.iri,
      localName,
      label: labels.en ?? labels[UNDETERMINED] ?? Object.values(labels)[0] ?? localName,
      description: descriptions.en ?? descriptions[UNDETERMINED] ?? Object.values(descriptions)[0],
      labels: Object.keys(labels).length ? labels : undefined,
      descriptions: Object.keys(descriptions).length ? descriptions : undefined,
      types: Array.from(d.types),
      domainSlug: `ext:${source.prefix}`,
      sourceArtifactUrl: source.url,
      relations,
      termStatus: d.deprecated ? "deprecated" : undefined,
      raw: {},
    });
    for (const sup of relations["rdfs:subClassOf"] ?? []) addTo(index.subClasses, sup, id);
    for (const sup of relations["rdfs:subPropertyOf"] ?? []) addTo(index.subProperties, sup, id);
    for (const key of DOMAIN_KEYS) for (const dom of relations[key] ?? []) addTo(index.propertiesByDomain, dom, id);
  }
  return index;
}

/**
 * Everything that "belongs to" a term, as terms to draw:
 * - for a class: the class, all its superclasses, its direct subclasses, and every
 *   property declaring it as (soft) domain — whose ranges then show up as
 *   further nodes that can be expanded in turn;
 * - for a property: the property, its super/subproperties, and its
 *   domains and ranges.
 * Returns [] when the term isn't defined in the vocabulary.
 */
export function neighbourhoodOf(index: ExternalVocabIndex, curie: string): VocabTerm[] {
  const term = index.terms.get(curie);
  if (!term) return [];
  const ids = new Set<string>([curie]);
  const rel = term.relations;
  const add = (list?: string[]) => list?.forEach((id) => index.terms.has(id) && ids.add(id));

  // The whole superclass chain (schema:CheckAction → FindAction → Action → Thing),
  // so a class whose properties are all inherited still shows where they come from.
  const queue = [...(rel["rdfs:subClassOf"] ?? [])];
  while (queue.length) {
    const sup = queue.shift() as string;
    if (ids.has(sup) || !index.terms.has(sup)) continue;
    ids.add(sup);
    queue.push(...(index.terms.get(sup)?.relations["rdfs:subClassOf"] ?? []));
  }
  add(index.subClasses.get(curie));
  add(index.propertiesByDomain.get(curie));
  add(rel["rdfs:subPropertyOf"]);
  add(index.subProperties.get(curie));
  for (const key of [...DOMAIN_KEYS, "rdfs:range", "schema:rangeIncludes"]) add(rel[key]);

  return Array.from(ids).map((id) => index.terms.get(id) as VocabTerm);
}

const cache = new Map<string, Promise<ExternalVocabIndex>>();

/** Downloads and indexes a vocabulary once per page session. */
export function loadExternalVocabulary(source: ExternalVocabularySource): Promise<ExternalVocabIndex> {
  let pending = cache.get(source.prefix);
  if (!pending) {
    pending = fetch(source.url)
      .then((res) => {
        if (!res.ok) throw new Error(`${source.label}: HTTP ${res.status}`);
        return res.text();
      })
      .then((text) => parseExternalVocabulary(text, source));
    pending.catch(() => cache.delete(source.prefix)); // allow a retry after a failure
    cache.set(source.prefix, pending);
  }
  return pending;
}
