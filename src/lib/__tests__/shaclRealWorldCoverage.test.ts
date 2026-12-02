import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EPCIS_CORE_SCHEMA, mergeSchemas, parseRdfText, validate, type JsonLdDocumentLoader } from "@/validator-core";
import { buildDomainSchema, toAbsoluteIri } from "@/lib/shaclAdapter";
import { parseVocabularyDocument } from "@/lib/vocabParser";

/**
 * Regression test for "the validator always says ✓ Data conforms".
 *
 * Uses the *published* rail shapes (Rail-SHACL.json, Rail-EPCIS-SHACL-Generic.json),
 * the published rail vocabulary, and offline snapshots of every remote
 * @context the documents pull in (rail → disco → official EPCIS 2.0 →
 * CBV/GS1 sub-contexts; see fixtures/contexts/index.json). Note:
 * https://gs1-epcis-reg.org/rail/rail-context.jsonld (referenced by the
 * shapes) is mapped to the ref.gs1.ch rail context — assumed identical.
 *
 * Before the fix, every shape selected 0 focus nodes against real EPCIS
 * data, so even a grossly invalid document "conformed".
 */
const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf-8");
const contextIndex: Record<string, string> = JSON.parse(fixture("contexts/index.json"));

const loader: JsonLdDocumentLoader = async (url) => {
  const file = contextIndex[url];
  if (!file) throw new Error("no snapshot for " + url);
  return { document: JSON.parse(fixture(`contexts/${file}`)), documentUrl: url };
};

async function load(name: string, role: "data" | "shapes") {
  return (await parseRdfText(fixture(name), "jsonld", undefined, loader, role)).quads;
}

const railTerms = parseVocabularyDocument(JSON.parse(fixture("gs1RailVoc.production.jsonld")), {
  domainSlug: "rail",
  sourceArtifactUrl: "https://ref.gs1.ch/voc/rail/gs1RailVoc.jsonld",
});
const schema = mergeSchemas(EPCIS_CORE_SCHEMA, buildDomainSchema(railTerms));

async function allShapes() {
  return [...(await load("Rail-SHACL.json", "shapes")), ...(await load("Rail-EPCIS-SHACL-Generic.json", "shapes"))];
}

describe("real-world SHACL coverage (rail / EPCIS 2.0)", () => {
  it("without schema: nothing is checked — conforms is vacuous and coverage says so", async () => {
    const report = await validate(await allShapes(), await load("EPCIS_SensorEvent_Invalid.json", "data"));
    expect(report.conforms).toBe(true);
    expect(report.coverage.totalFocusNodes).toBe(0);
    expect(report.coverage.matchedShapes).toBe(0);
    expect(report.coverage.totalShapes).toBeGreaterThan(10);
  });

  it("with EPCIS + domain schema: the invalid document is rejected with the expected findings", async () => {
    const report = await validate(await allShapes(), await load("EPCIS_SensorEvent_Invalid.json", "data"), { schema });
    expect(report.conforms).toBe(false);
    expect(report.inferredTypeCount).toBeGreaterThan(0);
    const matched = (suffix: string) =>
      report.coverage.shapes.find((s) => s.shape.endsWith(suffix))!.focusNodeCount;
    expect(matched("EPCISEventShape")).toBe(1);
    expect(matched("SensorMetadataShape")).toBe(1);
    expect(matched("SensorReportShape")).toBe(1);
    expect(matched("PlaceShape")).toBe(1); // readPoint → gs1:Place via rdfs:range

    const byPath = (local: string) => report.results.filter((r) => r.path?.endsWith("/" + local));
    expect(byPath("eventTime").length).toBeGreaterThan(0); // missing
    expect(byPath("eventTimeZoneOffset").length).toBeGreaterThan(0); // missing
    expect(byPath("sideIndicator").some((r) => r.value === "5")).toBe(true); // out of range
  });

  it("vocabulary individuals satisfy sh:class: typeWtms WILD is a rail:TypesWTMS", async () => {
    const data = await load("EPCIS_SensorEvent_Invalid.json", "data");
    const shapes = await allShapes();
    const epcisOnly = await validate(shapes, data, { schema: EPCIS_CORE_SCHEMA });
    const withDomain = await validate(shapes, data, { schema });
    const typeWtms = (r: typeof epcisOnly) => r.results.filter((x) => x.path?.endsWith("/typeWtms"));
    expect(typeWtms(epcisOnly).length).toBe(1);
    expect(typeWtms(withDomain).length).toBe(0);
  });

  it("the original sample document now matches the EPCIS event shapes", async () => {
    const report = await validate(await allShapes(), await load("SHACL_ValidationTest.json", "data"), { schema });
    expect(report.coverage.totalFocusNodes).toBeGreaterThan(0);
    // It carries epcis:persistentDisposition, which PersistentDispositionForbidden rejects.
    expect(report.results.some((r) => r.sourceShape?.endsWith("PersistentDispositionForbidden"))).toBe(true);
  });
});

describe("buildDomainSchema", () => {
  it("expands CURIEs the vocabulary's own context left compact", () => {
    expect(toAbsoluteIri("gs1:Place")).toBe("https://gs1.org/voc/Place");
    expect(toAbsoluteIri("https://x.org/a")).toBe("https://x.org/a");
    expect(toAbsoluteIri("unknown:thing")).toBeUndefined();
  });

  it("derives ranges, individuals and no meta/datatype noise from the real rail vocabulary", () => {
    const s = buildDomainSchema(railTerms);
    expect(s.instanceOf).toContainEqual(["https://ref.gs1.ch/voc/rail/typeWtms-WILD", "https://ref.gs1.ch/voc/rail/TypesWTMS"]);
    expect(s.ranges.some(([, r]) => r.startsWith("http://www.w3.org/2001/XMLSchema#"))).toBe(false);
    expect(s.instanceOf!.some(([, c]) => c.startsWith("http://www.w3.org/2002/07/owl#"))).toBe(false);
  });
});
