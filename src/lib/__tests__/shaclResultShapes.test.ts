import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EPCIS_CORE_SCHEMA, parseRdfText, parseTurtle, validate, type JsonLdDocumentLoader } from "@/validator-core";

/**
 * Per-result sh:message handling and the shape's Turtle source shown in the
 * violation detail (validator-core/shapeSource.ts, shaclEngine.ts annotateWithShapes).
 */
const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf-8");
const contextIndex: Record<string, string> = JSON.parse(fixture("contexts/index.json"));
const contextLoader: JsonLdDocumentLoader = async (url) => {
  const file = contextIndex[url];
  if (!file) throw new Error("no snapshot for " + url);
  return { document: JSON.parse(fixture(`contexts/${file}`)), documentUrl: url };
};
const invalidData = async () =>
  (await parseRdfText(fixture("EPCIS_SensorEvent_Invalid.json"), "jsonld", undefined, contextLoader)).quads;

const EX = "https://ex.org/";
const data = parseTurtle(`<${EX}thing1> a <${EX}Thing> .`);
const run = (shapesTtl: string) =>
  validate(
    parseTurtle(`@prefix sh: <http://www.w3.org/ns/shacl#> . @prefix ex: <${EX}> .\n${shapesTtl}`),
    data,
    { languages: ["de", "en"] }
  );

describe("result messages", () => {
  it("uses the property shape's own sh:message, in the preferred language", async () => {
    const r = await run(`ex:ThingShape a sh:NodeShape ; sh:targetClass ex:Thing ;
      sh:property [ sh:path ex:name ; sh:minCount 1 ; sh:message "name fehlt"@de , "name missing"@en ] .`);
    expect(r.results).toHaveLength(1);
    expect(r.results[0].message).toBe("name fehlt");
    expect(r.results[0].messageSource).toBe("shape");
    expect(r.results[0].engineMessage).toBeUndefined();
  });

  it("falls back to the enclosing node shape's sh:message, keeping the engine text", async () => {
    const r = await run(`ex:ThingShape a sh:NodeShape ; sh:targetClass ex:Thing ; sh:message "Thing is incomplete"@en ;
      sh:property [ sh:path ex:name ; sh:minCount 1 ] .`);
    expect(r.results[0].message).toBe("Thing is incomplete");
    expect(r.results[0].messageSource).toBe("parentShape");
    expect(r.results[0].engineMessage).toMatch(/Less than 1 values/);
  });

  it("marks the engine's generic text when no sh:message exists anywhere", async () => {
    const r = await run(`ex:ThingShape a sh:NodeShape ; sh:targetClass ex:Thing ;
      sh:property [ sh:path ex:name ; sh:minCount 1 ] .`);
    expect(r.results[0].messageSource).toBe("engine");
    expect(r.results[0].message).toMatch(/Less than 1 values/);
  });
});

describe("shape source (Turtle) per result", () => {
  it("prints a blank-node property shape with its parent, lists and nested shapes inlined", async () => {
    const r = await run(`ex:ThingShape a sh:NodeShape ; sh:targetClass ex:Thing ;
      sh:property [ sh:path ex:kind ; sh:minCount 1 ; sh:in ( ex:a ex:b ) ; sh:or ( [ sh:datatype <http://www.w3.org/2001/XMLSchema#string> ] [ sh:nodeKind sh:IRI ] ) ] .`);
    const src = r.results[0].shapeSource!;
    expect(src).toContain("# sh:property of <https://ex.org/ThingShape>");
    expect(src).toContain("sh:path <https://ex.org/kind>");
    expect(src).toContain("sh:minCount 1");
    expect(src).toContain("sh:in ( <https://ex.org/a> <https://ex.org/b> )");
    expect(src).toMatch(/sh:or \( \[\s+sh:datatype xsd:string\s+\] \[\s+sh:nodeKind sh:IRI\s+\] \)/);
    expect(src).toMatch(/^@prefix sh: <http:\/\/www\.w3\.org\/ns\/shacl#> \./m);
    // The rendering is valid Turtle that round-trips to the same shape triples.
    expect(parseTurtle(src.replace(/^#.*$/m, "")).length).toBe(14); // 4 own + 2 sh:in cells×2 + 2 sh:or cells×2 + 2 nested
  });

  it("real rail shapes: named imported shape and blank-node DISCO shape, both with sh:message", async () => {
    const report = await validate(parseTurtle(fixture("rail-shacl.ttl")), await invalidData(), {
      schema: EPCIS_CORE_SCHEMA,
      importGraph: async () => parseTurtle(fixture("EPCIS-SHACL.ttl")),
    });
    const base = report.results.find((x) => x.sourceShape === "https://ref.gs1.org/epcis/EventTimeShape")!;
    expect(base.shapeSource).toMatch(/^epcis:EventTimeShape\n {4}a sh:PropertyShape ;\n {4}sh:path epcis:eventTime ;/m);
    const disco = report.results.find((x) => x.message.startsWith("[DISCO-EV-01]"))!;
    expect(disco.messageSource).toBe("shape");
    expect(disco.shapeSource).toContain("# sh:property of discosh:EventCoreShape");
    expect(disco.shapeSource).toContain('"@de');
    expect(report.results.every((x) => x.shapeSource)).toBe(true);
  });
});
