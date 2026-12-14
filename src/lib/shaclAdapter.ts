import {
  detectLikelyDomains,
  extractContextUrls,
  inferShapesFromOntology,
  parseRdfText,
  type DomainCandidate,
  type DomainMatch,
  type JsonLdDocumentLoader,
  type OntologyTermLike,
  type RdfsSchema,
} from "@/validator-core";
import { DataFactory } from "n3";
import type { Quad } from "n3";
import { loadDomainTerms, resolveVersionTag, versionTagOf } from "./registryClient";
import type { Artifact, DomainEntry, RegistryManifest, VocabTerm } from "@/types/registry";

const RDFS_SUBCLASSOF = "http://www.w3.org/2000/01/rdf-schema#subClassOf";

/**
 * Fallback prefixes for CURIEs a vocabulary's own @context didn't expand
 * (vocabParser keeps those as-is, e.g. rdfs:domain "gs1:Place" or
 * @type "owl:Class"). Without this, such values became named nodes with
 * the literal IRI "gs1:Place" and matched nothing.
 */
const WELL_KNOWN_PREFIXES: Record<string, string> = {
  rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  rdfs: "http://www.w3.org/2000/01/rdf-schema#",
  owl: "http://www.w3.org/2002/07/owl#",
  xsd: "http://www.w3.org/2001/XMLSchema#",
  skos: "http://www.w3.org/2004/02/skos/core#",
  dct: "http://purl.org/dc/terms/",
  dcterms: "http://purl.org/dc/terms/",
  sh: "http://www.w3.org/ns/shacl#",
  schema: "https://schema.org/",
  gs1: "https://gs1.org/voc/",
  epcis: "https://ref.gs1.org/epcis/",
  cbv: "https://ref.gs1.org/cbv/",
};

/** Expands a CURIE via WELL_KNOWN_PREFIXES; returns undefined if the value isn't an absolute IRI afterwards. */
export function toAbsoluteIri(value: string): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || value.startsWith("urn:")) return value;
  const idx = value.indexOf(":");
  if (idx > 0) {
    const base = WELL_KNOWN_PREFIXES[value.slice(0, idx)];
    if (base) return base + value.slice(idx + 1);
  }
  return undefined;
}

const META_NAMESPACES = [
  "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  "http://www.w3.org/2000/01/rdf-schema#",
  "http://www.w3.org/2002/07/owl#",
  "http://www.w3.org/ns/shacl#",
  "http://purl.org/vocommons/voaf#",
];
const isMetaIri = (iri: string) => META_NAMESPACES.some((ns) => iri.startsWith(ns));
const isDatatypeIri = (iri: string) =>
  iri.startsWith("http://www.w3.org/2001/XMLSchema#") ||
  iri === "http://www.w3.org/2000/01/rdf-schema#Literal" ||
  iri === "http://www.w3.org/1999/02/22-rdf-syntax-ns#langString";

/**
 * Derives the RDFS schema a domain's own vocabulary/ontology implies —
 * class hierarchy, class-valued property ranges and declared individuals
 * (code-list values) — for validator-core's applyRdfsTyping(). SHACL
 * targets and sh:class only see the *data* graph, and instance data
 * states none of this itself; see src/validator-core/entailment.ts.
 */
export function buildDomainSchema(terms: VocabTerm[]): RdfsSchema {
  const subClassOf: Array<[string, string]> = [];
  const ranges: Array<[string, string]> = [];
  const instanceOf: Array<[string, string]> = [];
  for (const term of terms) {
    const id = toAbsoluteIri(term.id);
    if (!id) continue;
    for (const sup of term.relations["rdfs:subClassOf"] ?? []) {
      const supIri = toAbsoluteIri(sup);
      if (supIri) subClassOf.push([id, supIri]);
    }
    for (const range of term.relations["rdfs:range"] ?? []) {
      const rangeIri = toAbsoluteIri(range);
      if (rangeIri && !isDatatypeIri(rangeIri) && !isMetaIri(rangeIri)) ranges.push([id, rangeIri]);
    }
    for (const type of term.types) {
      const typeIri = toAbsoluteIri(type);
      if (typeIri && !isMetaIri(typeIri)) instanceOf.push([id, typeIri]);
    }
  }
  return { subClassOf, ranges, instanceOf };
}

/**
 * rdfs:subClassOf quads from a domain's ontology terms. Kept for callers
 * that want raw quads; the validator itself now uses buildDomainSchema()
 * + validate(..., { schema }), which also covers ranges and individuals.
 */
export function buildClassHierarchyQuads(terms: VocabTerm[]): Quad[] {
  const { namedNode, quad } = DataFactory;
  return buildDomainSchema(terms).subClassOf.map(([sub, sup]) =>
    quad(namedNode(sub), namedNode(RDFS_SUBCLASSOF), namedNode(sup))
  );
}

export interface ResolvedShapes {
  shapeQuads: Quad[];
  /** True if no real SHACL file was found and these were heuristically derived from the ontology instead. */
  estimated: boolean;
  /** Human labels of the artifact(s) actually used — SHACL filenames, or a note that shapes were inferred. */
  sourceLabels: string[];
  /** RDFS schema implied by this domain's own vocabulary — see buildDomainSchema(). Pass to validate() via { schema }. */
  schema: RdfsSchema;
}

function toOntologyTermLike(term: VocabTerm): OntologyTermLike {
  return { id: term.id, label: term.label, types: term.types, relations: term.relations };
}

/**
 * Fetches a URL, falling back to this app's own same-origin proxy
 * (api/src/functions/proxyFetch.js, GET /api/proxy?url=...) if the direct
 * browser fetch fails — which, for a third-party host, is often actually
 * a CORS rejection (no Access-Control-Allow-Origin) rather than the host
 * being unreachable at all: the proxy's server-side fetch is never
 * subject to CORS, and relays the response with that header added. Used
 * for anything the validator needs to dereference that isn't already
 * known to come from a CORS-reliable host (GitHub Pages already sends
 * Access-Control-Allow-Origin: *, so this fallback is rarely even
 * exercised for this app's own manifest-known artifacts — it mainly
 * matters for genuinely external references like a data document's own
 * remote @context).
 */
async function fetchTextWithProxyFallback(
  url: string,
  accept: string
): Promise<{ text: string; contentType: string | null }> {
  try {
    const res = await fetch(url, { headers: { Accept: accept } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { text: await res.text(), contentType: res.headers.get("content-type") };
  } catch (directError) {
    try {
      const res = await fetch(`/api/proxy?url=${encodeURIComponent(url)}`);
      if (!res.ok) {
        const body = await res.json().catch(() => undefined);
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      return { text: await res.text(), contentType: res.headers.get("content-type") };
    } catch (proxyError) {
      const directMsg = directError instanceof Error ? directError.message : String(directError);
      const proxyMsg = proxyError instanceof Error ? proxyError.message : String(proxyError);
      throw new Error(`Could not load ${url} (direct: ${directMsg}; via proxy: ${proxyMsg})`);
    }
  }
}

/**
 * Builds a jsonld.js document loader that resolves any @context (or other
 * referenced document) URL the manifest already knows about — every
 * artifact's public `url` — directly from its `source` (the actual,
 * always-reachable GitHub Pages location), instead of the public URL
 * itself. This matters because the public resolver host
 * (e.g. gs1-epcis-reg.org) may not have its custom domain live yet, or —
 * once it is — a browser's cross-origin fetch of it still depends on the
 * resolver correctly following redirects through to a CORS-enabled final
 * response; going straight to the known-good `source` sidesteps both
 * failure modes entirely for anything this app already indexes.
 *
 * URLs the manifest doesn't know about (e.g. a genuinely external context
 * like ref.gs1.org's own EPCIS context) fall through to
 * fetchTextWithProxyFallback — a plain fetch first, then this app's own
 * CORS-relay proxy if that fails, rather than jsonld.js's full default
 * loader.
 */
export function buildManifestDocumentLoader(manifest: RegistryManifest): JsonLdDocumentLoader {
  const urlToSource = new Map<string, string>();
  for (const domain of manifest.domains) {
    for (const artifact of domain.artifacts) {
      urlToSource.set(artifact.url, artifact.source);
    }
  }

  return async (url: string) => {
    const fetchUrl = urlToSource.get(url) ?? url;
    const { text } = await fetchTextWithProxyFallback(fetchUrl, "application/ld+json, application/json;q=0.9");
    return { document: JSON.parse(text), documentUrl: url };
  };
}

/**
 * Fetches a URL with an Accept header that prefers RDF representations —
 * this is what makes "paste a resolver URL like
 * https://gs1-epcis-reg.org/rail/geo" work: a content-negotiating
 * endpoint (see api/src/functions/resolve.js) returns the JSON-LD/Turtle
 * representation instead of the HTML page for this request, the same way
 * curl -H "Accept: application/ld+json" does. Plain file URLs (e.g. a
 * raw GitHub Pages .jsonld link) simply ignore the header and return
 * their one representation, which also works fine here. Falls back to
 * this app's own CORS-relay proxy if the direct fetch fails — see
 * fetchTextWithProxyFallback().
 */
export async function fetchRdfWithContentNegotiation(
  url: string
): Promise<{ text: string; contentType: string | null }> {
  return fetchTextWithProxyFallback(
    url,
    "application/ld+json, text/turtle;q=0.9, application/rdf+xml;q=0.8, application/json;q=0.5"
  );
}

/**
 * Loader for owl:imports in shapes graphs (validate(..., { importGraph })),
 * e.g. rail-shacl.ttl importing https://ref.gs1.org/standards/epcis/epcis-shacl.ttl.
 * A URL the manifest publishes is read from its `source` (like
 * buildManifestDocumentLoader); anything else is fetched with RDF content
 * negotiation and this app's CORS-relay proxy as fallback. Parsed as a
 * shapes document, Turtle or JSON-LD by content type / content sniffing.
 */
export function buildImportGraphLoader(
  manifest: RegistryManifest | undefined,
  documentLoader?: JsonLdDocumentLoader
): (url: string) => Promise<Quad[]> {
  const urlToSource = new Map<string, string>();
  for (const domain of manifest?.domains ?? []) {
    for (const artifact of domain.artifacts) urlToSource.set(artifact.url, artifact.source);
  }
  return async (url: string) => {
    const { text, contentType } = await fetchRdfWithContentNegotiation(urlToSource.get(url) ?? url);
    const { quads } = await parseRdfText(text, undefined, contentType ?? undefined, documentLoader, "shapes");
    return quads;
  };
}

/** Fetches and parses one SHACL artifact into quads — the primitive the per-file selection UI in ValidatePage builds on. */
export async function loadShaclArtifactQuads(artifact: Artifact, documentLoader?: JsonLdDocumentLoader): Promise<Quad[]> {
  const { text, contentType } = await fetchRdfWithContentNegotiation(artifact.source);
  const format = artifact.mediaType === "text/turtle" ? "turtle" : "jsonld";
  const { quads } = await parseRdfText(text, format, contentType ?? undefined, documentLoader, "shapes");
  return quads;
}

/**
 * Finds the SHACL artifacts published for a domain at a given (status, versionTag) — every matching file, not just one.
 * For "deprecated" without a versionTag, the most recent deprecated version is used (see resolveVersionTag()).
 */
export function findShaclArtifacts(domain: DomainEntry, status: Artifact["status"], versionTag?: string): Artifact[] {
  const tag = resolveVersionTag(domain, status, versionTag);
  return domain.artifacts.filter(
    (a) => a.kind === "shacl" && a.status === status && (status !== "deprecated" || versionTagOf(a) === tag)
  );
}

/**
 * Resolves the shapes to validate against for one domain/version:
 * every published SHACL file for that (status, versionTag) if any exist
 * (merged into one shapes graph — "intelligent" here means "use
 * everything the domain actually publishes", not guessing which one
 * file is the right one), otherwise a best-effort shapes graph inferred
 * from that domain's own ontology/vocabulary — always flagged as
 * estimated so the UI can warn accordingly.
 */
export async function resolveShapesForDomain(
  domain: DomainEntry,
  status: Artifact["status"],
  versionTag?: string,
  documentLoader?: JsonLdDocumentLoader
): Promise<ResolvedShapes> {
  const shaclArtifacts = findShaclArtifacts(domain, status, versionTag);

  if (shaclArtifacts.length > 0) {
    const [parsed, terms] = await Promise.all([
      Promise.all(shaclArtifacts.map((a) => loadShaclArtifactQuads(a, documentLoader))),
      // Real SHACL files constrain instance data, but say nothing about
      // the class hierarchy itself — that ontology fact still has to come
      // from the domain's own vocabulary/ontology artifacts. Best-effort:
      // an unreachable ontology shouldn't block validation against the
      // (already loaded) real shapes, just mean subclass-target shapes
      // may under-match.
      loadDomainTerms(domain, status, versionTag).catch(() => [] as VocabTerm[]),
    ]);
    return {
      shapeQuads: parsed.flat(),
      estimated: false,
      sourceLabels: shaclArtifacts.map((a) => a.label),
      schema: buildDomainSchema(terms),
    };
  }

  const terms = await loadDomainTerms(domain, status, versionTag);
  const shapeQuads = inferShapesFromOntology(terms.map(toOntologyTermLike));
  return {
    shapeQuads,
    estimated: true,
    sourceLabels: [`Inferred from the ${domain.label} ontology (no SHACL file published for this version)`],
    schema: buildDomainSchema(terms),
  };
}

/**
 * Loads every published domain's current terms (best-effort — a domain
 * whose vocabulary fails to load is skipped, not fatal) and ranks them by
 * overlap with the given data, for the "detect which domain this data
 * belongs to" step in the standalone/global validator.
 */
/**
 * Detects every domain a data document plausibly belongs to — not just
 * the single best guess — since one document (e.g. an EPCIS document)
 * can legitimately mix terms from several domains at once (GS1 Discovery
 * Service "disco" master-data terms alongside "rail" sensor terms in the
 * same event, say). Two signals are combined:
 *
 *  1. **@context URL matching** (primary, checked first): every string
 *     URL in the document's own top-level @context is compared against
 *     every artifact `url` published in the manifest. A document that
 *     explicitly declares `"@context": ["https://gs1-epcis-reg.org/rail/rail-context.jsonld"]`
 *     is about as strong a signal as exists — the author said which
 *     vocabulary this is. This alone resolves the common case correctly
 *     even before any domain vocabulary has been loaded.
 *  2. **Term-IRI overlap** (secondary, always also run): catches domains
 *     used without an explicit matching @context entry (e.g. terms
 *     brought in via an inline prefix mapping, or a document whose
 *     @context references a *different* URL than the one this manifest
 *     happens to publish for the same vocabulary).
 *
 * Every domain flagged by either signal is returned — callers should
 * treat this as "these domains are all relevant", not "pick the top
 * one". `via` on each match records which signal(s) found it, purely for
 * transparency in the UI (e.g. "detected via @context" vs "detected via
 * term overlap").
 */
export async function detectDomainsForData(
  rawDoc: unknown,
  dataQuads: Quad[],
  manifest: RegistryManifest
): Promise<DomainMatch[]> {
  const urlToDomainSlug = new Map<string, string>();
  for (const domain of manifest.domains) {
    for (const artifact of domain.artifacts) {
      urlToDomainSlug.set(artifact.url, domain.slug);
    }
  }
  const contextSlugs = new Set(
    extractContextUrls(rawDoc)
      .map((url) => urlToDomainSlug.get(url))
      .filter((slug): slug is string => Boolean(slug))
  );

  const candidates: DomainCandidate[] = [];
  await Promise.all(
    manifest.domains.map(async (domain) => {
      try {
        const terms = await loadDomainTerms(domain, "current");
        candidates.push({ domainSlug: domain.slug, knownTermIris: new Set(terms.map((t) => t.id)) });
      } catch {
        // domain vocabulary unreachable — simply excluded from detection, not a hard failure
      }
    })
  );
  const termMatches = detectLikelyDomains(dataQuads, candidates);
  const termSlugs = new Set(termMatches.map((m) => m.domainSlug));

  const byOverlap = new Map(termMatches.map((m) => [m.domainSlug, m.overlapCount]));
  const allSlugs = new Set([...contextSlugs, ...termSlugs]);

  const combined: DomainMatch[] = Array.from(allSlugs).map((domainSlug) => ({
    domainSlug,
    overlapCount: byOverlap.get(domainSlug) ?? 0,
    via: contextSlugs.has(domainSlug) ? "context" : "terms",
  }));

  // @context matches first (the stronger signal), each tier then by overlap count.
  return combined.sort((a, b) => {
    if (a.via !== b.via) return a.via === "context" ? -1 : 1;
    return b.overlapCount - a.overlapCount;
  });
}
