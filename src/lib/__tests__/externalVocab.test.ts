import { describe, expect, it } from "vitest";
import { neighbourhoodOf, parseExternalVocabulary, sourceFor, toExternalCurie } from "@/lib/externalVocab";
import { EXTERNAL_VOCABULARIES } from "@/config/externalVocabularies";

// Shaped like the real EPCIS.ttl (owl:unionOf domains, schema:domainIncludes, http://schema.org/ prefix).
const EPCIS_TTL = `
@prefix epcis: <https://ref.gs1.org/epcis/> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix schema: <http://schema.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

epcis:SensorElement a owl:Class, rdfs:Class ; rdfs:label "SensorElement"@en .
epcis:SensorReport a owl:Class, rdfs:Class ; rdfs:label "SensorReport"@en ;
  rdfs:comment "A sensor report."@en .
epcis:SensorMetadata a owl:Class ; rdfs:label "SensorMetadata"@en .
epcis:sensorReport a owl:ObjectProperty ; rdfs:label "sensorReport"@en ;
  rdfs:domain epcis:SensorElement ; rdfs:range epcis:SensorReport .
epcis:value a owl:DatatypeProperty ; rdfs:label "value"@en ;
  rdfs:domain epcis:SensorReport ; schema:domainIncludes epcis:SensorReport ; rdfs:range xsd:double .
epcis:deviceID a owl:ObjectProperty ; rdfs:label "deviceID"@en ;
  rdfs:domain [ a owl:Class ; owl:unionOf (epcis:SensorMetadata epcis:SensorReport) ] .
epcis:oldThing a owl:DatatypeProperty ; owl:deprecated true ; rdfs:domain epcis:SensorReport .
epcis:Hazard rdfs:subClassOf epcis:SensorReport ; a owl:Class .
epcis:Gas a owl:Class ; rdfs:subClassOf epcis:Hazard .
`;

const epcis = EXTERNAL_VOCABULARIES.find((s) => s.prefix === "epcis")!;

describe("externalVocab", () => {
  it("normalises CURIEs and IRIs and finds their source", () => {
    expect(toExternalCurie(" https://schema.org/CheckAction ")).toBe("schema:CheckAction");
    expect(toExternalCurie("http://schema.org/CheckAction")).toBe("schema:CheckAction");
    expect(toExternalCurie("https://ref.gs1.org/epcis/SensorReport")).toBe("epcis:SensorReport");
    expect(sourceFor("epcis:SensorReport")?.label).toBe("GS1 EPCIS ontology");
    expect(sourceFor("https://gs1.org/voc/Product")?.prefix).toBe("gs1");
    expect(sourceFor("foo:Bar")).toBeUndefined();
  });

  it("indexes terms, union domains and deprecation", () => {
    const index = parseExternalVocabulary(EPCIS_TTL, epcis);
    expect(index.terms.get("epcis:SensorReport")).toMatchObject({ label: "SensorReport", description: "A sensor report." });
    expect(index.terms.get("epcis:deviceID")?.relations["rdfs:domain"]).toEqual(["epcis:SensorMetadata", "epcis:SensorReport"]);
    expect(index.terms.get("epcis:oldThing")?.termStatus).toBe("deprecated");
    expect(index.propertiesByDomain.get("epcis:SensorReport")?.sort()).toEqual(["epcis:deviceID", "epcis:oldThing", "epcis:value"]);
  });

  it("returns everything that belongs to a class", () => {
    const index = parseExternalVocabulary(EPCIS_TTL, epcis);
    const ids = neighbourhoodOf(index, "epcis:SensorReport").map((t) => t.id.replace("https://ref.gs1.org/epcis/", "epcis:")).sort();
    // itself, its properties (by domain, incl. union and domainIncludes) and its subclass
    expect(ids).toEqual(["epcis:Hazard", "epcis:SensorReport", "epcis:deviceID", "epcis:oldThing", "epcis:value"]);
    expect(neighbourhoodOf(index, "epcis:Nope")).toEqual([]);
  });

  it("includes the whole superclass chain", () => {
    const index = parseExternalVocabulary(EPCIS_TTL, epcis);
    const ids = neighbourhoodOf(index, "epcis:Gas").map((t) => t.localName).sort();
    expect(ids).toEqual(["Gas", "Hazard", "SensorReport"]);
  });

  it("returns domains and ranges of a property", () => {
    const index = parseExternalVocabulary(EPCIS_TTL, epcis);
    const ids = neighbourhoodOf(index, "epcis:sensorReport").map((t) => t.localName).sort();
    expect(ids).toEqual(["SensorElement", "SensorReport", "sensorReport"]);
  });
});

describe("cleanMarkup", () => {
  it("turns schema.org wiki and Markdown links into plain text", async () => {
    const { cleanMarkup } = await import("@/lib/externalVocab");
    expect(cleanMarkup("Instances of [[Observation]] or [[value] see [the docs](https://x.org).")).toBe("Instances of Observation or value see the docs.");
  });
});
