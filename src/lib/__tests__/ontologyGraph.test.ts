import { describe, expect, it } from "vitest";
import { parseVocabularyDocument } from "@/lib/vocabParser";
import { buildOntologyGraph, classifyTerm, compactIri } from "@/lib/ontologyGraph";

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
    expect(g.nodes.find((n) => n.label === "owl:Thing")?.kind).toBe("external");
  });

  it("links references into another registry domain to that domain's term page", () => {
    const g = buildOntologyGraph(terms, { knownDomains: known });
    const sector = g.nodes.find((n) => n.iri === "https://ref.gs1.ch/voc/disco/SectorType");
    expect(sector).toMatchObject({ kind: "external", otherDomain: { slug: "disco", localName: "SectorType" } });
    const schemaProduct = g.nodes.find((n) => n.label === "schema:Product");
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
