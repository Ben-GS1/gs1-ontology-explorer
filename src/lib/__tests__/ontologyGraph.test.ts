import { describe, expect, it } from "vitest";
import { parseVocabularyDocument } from "@/lib/vocabParser";
import { buildOntologyGraph, classifyTerm, compactIri } from "@/lib/ontologyGraph";
import type { VocabTerm } from "@/types/registry";

// Trimmed-down shapes of the real published vocabularies (bearing ontology,
// rail vocabulary, site-access code lists) — enough to cover every node and
// edge kind the graph viewer draws.
const doc = {
  "@context": [
    "https://ref.gs1.org/standards/epcis/epcis-context.jsonld",
    {
      ex: "https://ref.gs1.ch/voc/rail/",
      disco: "https://ref.gs1.ch/voc/disco/",
      xsd: "http://www.w3.org/2001/XMLSchema#",
      schema: "https://schema.org/",
    },
  ],
  "@graph": [
    { "@id": "ex:", "@type": ["voaf:Vocabulary", "owl:Ontology"], "rdfs:label": "Example" },
    { "@id": "ex:MachineElement", "@type": "owl:Class", "rdfs:label": { "@language": "en", "@value": "Machine Element" }, "rdfs:subClassOf": { "@id": "owl:Thing" } },
    { "@id": "ex:Bearing", "@type": "owl:Class", "rdfs:label": "Bearing", "rdfs:subClassOf": { "@id": "ex:MachineElement" } },
    {
      "@id": "ex:wheelDiameter",
      "@type": ["owl:DatatypeProperty", "rdf:Property"],
      "rdfs:label": "Wheel diameter",
      "rdfs:domain": { "@id": "ex:Bearing" },
      "rdfs:range": { "@id": "xsd:decimal" },
    },
    {
      "@id": "ex:sectorType",
      "@type": "owl:ObjectProperty",
      "rdfs:label": "Sector type",
      "rdfs:domain": { "@id": "schema:Product" },
      "rdfs:range": { "@id": "disco:SectorType" },
      "rdfs:seeAlso": { "@id": "gs1:geo" },
    },
    {
      "@id": "ex:nominalValue",
      "@type": ["owl:DatatypeProperty", "rdf:Property"],
      "rdfs:label": "Nominal Value",
      "schema:domainIncludes": [{ "@id": "schema:Observation" }, { "@id": "ex:NominalValueSet" }],
      "rdfs:range": "xsd:decimal",
    },
    { "@id": "ex:NominalValueSet", "@type": "owl:Class", "rdfs:label": "Nominal Value Set" },
    {
      "@id": "ex:fitsOn",
      "@type": "owl:ObjectProperty",
      "rdfs:label": "Fits on",
      "rdfs:domain": { "@type": "owl:Class", "owl:unionOf": { "@list": [{ "@id": "ex:Bearing" }, { "@id": "ex:NominalValueSet" }] } },
      "rdfs:range": { "@id": "ex:MachineElement" },
    },
    { "@id": "ex:OldPart", "@type": "owl:Class", "rdfs:label": "Old Part", "rdfs:subClassOf": { "@id": "ex:MachineElement" }, "sw:term_status": "deprecated" },
    { "@id": "ex:noDomain", "@type": "rdf:Property", "rdfs:label": "Loose property", "rdfs:range": { "@id": "xsd:string" } },
    { "@id": "ex:ColourCode", "@type": "owl:Class", "rdfs:subClassOf": { "@id": "skos:Concept" } },
    { "@id": "ex:ColourScheme", "@type": "skos:ConceptScheme", "rdfs:label": "Colours" },
    { "@id": "ex:RED", "@type": ["skos:Concept", "ex:ColourCode"], "skos:inScheme": { "@id": "ex:ColourScheme" }, "skos:prefLabel": "Red" },
  ],
};

const terms = parseVocabularyDocument(doc, { domainSlug: "rail", sourceArtifactUrl: "x" });
const known = [{ slug: "rail" }, { slug: "disco" }];

describe("compactIri / classifyTerm", () => {
  it("compacts well-known namespaces", () => {
    expect(compactIri("http://www.w3.org/2002/07/owl#Class")).toBe("owl:Class");
    expect(compactIri("https://ref.gs1.org/voc/Place")).toBe("gs1:Place");
    expect(compactIri("https://example.org/x")).toBe("https://example.org/x");
  });

  it("classifies classes, properties, schemes and concepts", () => {
    const kind = (local: string) => classifyTerm(terms.find((t) => t.localName === local)!);
    expect(kind("Bearing")).toBe("class");
    expect(kind("wheelDiameter")).toBe("property");
    expect(kind("ColourScheme")).toBe("scheme");
    expect(kind("RED")).toBe("concept");
  });
});

describe("buildOntologyGraph", () => {
  it("draws classes, properties, datatypes and external terms with their relations", () => {
    const g = buildOntologyGraph(terms, { knownDomains: known });
    const node = (local: string) => g.nodes.find((n) => n.termLocalName === local);

    expect(node("Bearing")?.kind).toBe("class");
    expect(node("wheelDiameter")?.kind).toBe("property");
    // The ontology header itself is never a node.
    expect(g.nodes.some((n) => n.label === "Example")).toBe(false);

    const bearing = node("Bearing")!.id;
    const machine = node("MachineElement")!.id;
    const prop = node("wheelDiameter")!.id;
    expect(g.edges).toContainEqual(expect.objectContaining({ kind: "subClassOf", source: bearing, target: machine }));
    expect(g.edges).toContainEqual(expect.objectContaining({ kind: "domain", source: bearing, target: prop }));

    // Datatypes get a node per property (no xsd:string hub).
    const range = g.edges.find((e) => e.kind === "range" && e.source === prop)!;
    expect(g.nodes.find((n) => n.id === range.target)).toMatchObject({ kind: "datatype", label: "xsd:decimal" });

    // External terms are dashed "external" nodes; owl:Thing is one of them.
    expect(g.nodes.find((n) => n.displayId === "owl:Thing")).toMatchObject({ kind: "external", label: "Thing", origin: "reference" });
  });

  it("links references into another registry domain to that domain's term page", () => {
    const g = buildOntologyGraph(terms, { knownDomains: known });
    const sector = g.nodes.find((n) => n.iri === "https://ref.gs1.ch/voc/disco/SectorType");
    expect(sector).toMatchObject({ kind: "external", otherDomain: { slug: "disco", localName: "SectorType" } });
    const schemaProduct = g.nodes.find((n) => n.displayId === "schema:Product");
    expect(schemaProduct?.externalUrl).toBe("https://schema.org/Product");
  });

  it("hides code values unless asked, and shows them with scheme and type edges when asked", () => {
    const hidden = buildOntologyGraph(terms);
    expect(hidden.nodes.some((n) => n.termLocalName === "RED")).toBe(false);

    const shown = buildOntologyGraph(terms, { includeIndividuals: true });
    const red = shown.nodes.find((n) => n.termLocalName === "RED")!;
    expect(red.kind).toBe("concept");
    const kindsFromRed = shown.edges.filter((e) => e.source === red.id).map((e) => e.kind).sort();
    expect(kindsFromRed).toEqual(["inScheme", "instanceOf"]);
  });

  it("collapses properties with domain and range into labelled edges", () => {
    const g = buildOntologyGraph(terms, { propertiesAsEdges: true });
    expect(g.nodes.some((n) => n.termLocalName === "wheelDiameter")).toBe(false);
    const edge = g.edges.find((e) => e.kind === "property" && e.termLocalName === "wheelDiameter");
    expect(edge).toMatchObject({ label: "Wheel diameter" });
    // A property without a domain can't become an edge, so it stays a node.
    expect(g.nodes.some((n) => n.termLocalName === "noDomain")).toBe(true);
  });

  it("can drop external terms and include see-also annotations", () => {
    const noExternal = buildOntologyGraph(terms, { includeExternal: false });
    expect(noExternal.nodes.some((n) => n.kind === "external")).toBe(false);
    expect(noExternal.edges.every((e) => noExternal.nodes.some((n) => n.id === e.source) && noExternal.nodes.some((n) => n.id === e.target))).toBe(true);

    expect(buildOntologyGraph(terms).edges.some((e) => e.kind === "seeAlso")).toBe(false);
    expect(buildOntologyGraph(terms, { includeAnnotations: true }).edges.some((e) => e.kind === "seeAlso")).toBe(true);
  });

  it("never produces dangling edges", () => {
    for (const opts of [{}, { includeIndividuals: true, includeAnnotations: true }, { propertiesAsEdges: true, includeExternal: false }]) {
      const g = buildOntologyGraph(terms, opts);
      const ids = new Set(g.nodes.map((n) => n.id));
      for (const e of g.edges) {
        expect(ids.has(e.source)).toBe(true);
        expect(ids.has(e.target)).toBe(true);
      }
    }
  });
});

describe("multiple domains, deprecated terms, IDs", () => {
  it("parses schema:domainIncludes and owl:unionOf domains into relations", () => {
    const nv = terms.find((t) => t.localName === "nominalValue")!;
    expect(nv.relations["schema:domainIncludes"]).toEqual(["https://schema.org/Observation", "https://ref.gs1.ch/voc/rail/NominalValueSet"]);
    const fits = terms.find((t) => t.localName === "fitsOn")!;
    expect(fits.relations["rdfs:domain"]).toEqual(["https://ref.gs1.ch/voc/rail/Bearing", "https://ref.gs1.ch/voc/rail/NominalValueSet"]);
  });

  it("draws a domain edge to every domain of a multi-domain property", () => {
    const g = buildOntologyGraph(terms);
    const nv = g.nodes.find((n) => n.termLocalName === "nominalValue")!;
    const domainSources = g.edges.filter((e) => e.kind === "domain" && e.target === nv.id).map((e) => g.nodes.find((n) => n.id === e.source)!.displayId);
    expect(domainSources.sort()).toEqual(["ex:NominalValueSet", "schema:Observation"]);

    const asEdges = buildOntologyGraph(terms, { propertiesAsEdges: true });
    expect(asEdges.edges.filter((e) => e.kind === "property" && e.termLocalName === "nominalValue")).toHaveLength(2);
    expect(asEdges.edges.filter((e) => e.kind === "property" && e.termLocalName === "fitsOn")).toHaveLength(2);
  });

  it("shows the ID next to the label", () => {
    const g = buildOntologyGraph(terms);
    expect(g.nodes.find((n) => n.termLocalName === "nominalValue")).toMatchObject({ label: "Nominal Value", displayId: "ex:nominalValue" });
    const edge = buildOntologyGraph(terms, { propertiesAsEdges: true }).edges.find((e) => e.termLocalName === "nominalValue");
    expect(edge).toMatchObject({ label: "Nominal Value", displayId: "ex:nominalValue" });
  });

  it("marks deprecated terms and their relations, and can hide them", () => {
    const g = buildOntologyGraph(terms);
    const old = g.nodes.find((n) => n.termLocalName === "OldPart")!;
    expect(old.deprecated).toBe(true);
    const sub = g.edges.find((e) => e.kind === "subClassOf" && e.source === old.id)!;
    expect(sub.deprecated).toBe(true);
    // Relations between non-deprecated terms are unaffected.
    expect(g.edges.find((e) => e.kind === "subClassOf" && e.source.endsWith("Bearing"))?.deprecated).toBeFalsy();

    const hidden = buildOntologyGraph(terms, { includeDeprecated: false });
    expect(hidden.nodes.some((n) => n.termLocalName === "OldPart")).toBe(false);
    expect(hidden.edges.some((e) => e.source === old.id || e.target === old.id)).toBe(false);
  });
});

describe("loaded external terms", () => {
  const ext = (id: string, label: string, types: string[], relations: Record<string, string[]>, deprecated = false): VocabTerm => ({
    id,
    localName: id.split("/").pop()!,
    label,
    types,
    domainSlug: "ext:schema",
    sourceArtifactUrl: "x",
    relations,
    termStatus: deprecated ? "deprecated" : undefined,
    raw: {},
  });
  const observation = ext("https://schema.org/Observation", "Observation", ["rdfs:Class"], { "rdfs:subClassOf": ["schema:Intangible"] });
  const measured = ext("https://schema.org/measuredProperty", "measuredProperty", ["rdf:Property"], {
    "schema:domainIncludes": ["schema:Observation"],
    "schema:rangeIncludes": ["schema:Property", "schema:Text"],
  });

  it("draws loaded terms with their relations, marked as loaded and expandable", () => {
    const g = buildOntologyGraph(terms, { externalTerms: [observation, measured], expandedIds: ["schema:Observation"] });
    const obs = g.nodes.find((n) => n.id === "schema:Observation")!;
    expect(obs).toMatchObject({ origin: "loaded", kind: "class", expanded: true, sourceLabel: "schema.org", displayId: "schema:Observation" });
    expect(obs.termLocalName).toBeUndefined();
    // The domain's own property still points at it…
    expect(g.edges).toContainEqual(expect.objectContaining({ kind: "domain", source: "schema:Observation", target: g.nodes.find((n) => n.termLocalName === "nominalValue")!.id }));
    // …and its own properties, ranges and superclass are drawn.
    expect(g.edges).toContainEqual(expect.objectContaining({ kind: "domain", source: "schema:Observation", target: "schema:measuredProperty" }));
    expect(g.edges).toContainEqual(expect.objectContaining({ kind: "subClassOf", source: "schema:Observation", target: "schema:Intangible" }));
    // schema:Text is a datatype box; schema:Property / schema:Intangible are expandable references.
    expect(g.nodes.find((n) => n.id === "schema:measuredProperty::schema:Text")?.kind).toBe("datatype");
    expect(g.nodes.find((n) => n.id === "schema:Intangible")).toMatchObject({ origin: "reference", expandable: true });
  });

  it("drops loaded terms with the external-terms toggle", () => {
    const g = buildOntologyGraph(terms, { externalTerms: [observation], includeExternal: false });
    expect(g.nodes.some((n) => n.origin !== "domain" && n.kind !== "datatype")).toBe(false);
  });
});
