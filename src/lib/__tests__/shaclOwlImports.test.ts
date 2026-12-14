import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EPCIS_CORE_SCHEMA, parseRdfText, parseTurtle, resolveOwlImports, validate, type JsonLdDocumentLoader } from "@/validator-core";

/**
 * Regression test for "importGraph parameter is required to load
 * owl:imports": the published rail-shacl.ttl (gh-pages current/…/rail/shacl/)
 * declares owl:imports <https://ref.gs1.org/standards/epcis/epcis-shacl.ttl>,
 * and rdf-validate-shacl threw on it, so nothing was validated at all.
 *
 * EPCIS-SHACL.ttl is the official file from github.com/gs1/EPCIS
 * (Ontology/EPCIS-SHACL.ttl), standing in for the ref.gs1.org URL.
 */
const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf-8");
const contextIndex: Record<string, string> = JSON.parse(fixture("contexts/index.json"));
const contextLoader: JsonLdDocumentLoader = async (url) => {
  const file = contextIndex[url];
  if (!file) throw new Error("no snapshot for " + url);
  return { document: JSON.parse(fixture(`contexts/${file}`)), documentUrl: url };
};

const EPCIS_SHACL_URL = "https://ref.gs1.org/standards/epcis/epcis-shacl.ttl";
const railShapes = () => parseTurtle(fixture("rail-shacl.ttl"));
const epcisShapes = parseTurtle(fixture("EPCIS-SHACL.ttl"));
const data = async () =>
  (await parseRdfText(fixture("EPCIS_SensorEvent_Invalid.json"), "jsonld", undefined, contextLoader)).quads;

describe("owl:imports in shapes graphs", () => {
  it("rail-shacl.ttl validates, with the imported EPCIS SHACL applied (was: engine threw)", async () => {
    const requested: string[] = [];
    const report = await validate(railShapes(), await data(), {
      schema: EPCIS_CORE_SCHEMA,
      importGraph: async (url) => {
        requested.push(url);
        if (url !== EPCIS_SHACL_URL) throw new Error("unexpected import " + url);
        return epcisShapes;
      },
    });
    expect(requested).toEqual([EPCIS_SHACL_URL]);
    expect(report.importedGraphs).toEqual([{ url: EPCIS_SHACL_URL, tripleCount: epcisShapes.length }]);
    expect(report.engineWarnings.filter((w) => w.includes("owl:imports"))).toEqual([]);
    expect(report.coverage.totalFocusNodes).toBeGreaterThan(0);
    // Shapes from the imported file take part in coverage like local ones.
    expect(report.coverage.shapes.some((s) => s.shape.startsWith("https://ref.gs1.org/epcis/"))).toBe(true);
    expect(report.conforms).toBe(false);
  });

  it("an import that cannot be loaded is a visible engine warning, not a failed run", async () => {
    const report = await validate(railShapes(), await data(), {
      schema: EPCIS_CORE_SCHEMA,
      importGraph: async () => {
        throw new Error("HTTP 404");
      },
    });
    expect(report.importedGraphs).toEqual([]);
    expect(report.engineWarnings.some((w) => w.includes(EPCIS_SHACL_URL) && w.includes("HTTP 404"))).toBe(true);
    expect(report.coverage.totalFocusNodes).toBeGreaterThan(0); // rail's own shapes still ran
  });

  it("without a loader, imports are skipped with a warning", async () => {
    const report = await validate(railShapes(), await data(), { schema: EPCIS_CORE_SCHEMA });
    expect(report.engineWarnings.some((w) => w.includes(EPCIS_SHACL_URL))).toBe(true);
  });

  it("resolves transitively, each URL once, and terminates on cycles", async () => {
    const graphs: Record<string, string> = {
      "https://ex.org/a": `<https://ex.org/a> <http://www.w3.org/2002/07/owl#imports> <https://ex.org/b> . <https://ex.org/s1> a <http://www.w3.org/ns/shacl#NodeShape> .`,
      "https://ex.org/b": `<https://ex.org/b> <http://www.w3.org/2002/07/owl#imports> <https://ex.org/a> . <https://ex.org/s2> a <http://www.w3.org/ns/shacl#NodeShape> .`,
    };
    const root = parseTurtle(
      `<https://ex.org/root> <http://www.w3.org/2002/07/owl#imports> <https://ex.org/a> , <https://ex.org/b> .`
    );
    const calls: string[] = [];
    const { quads, imported, warnings } = await resolveOwlImports(root, async (url) => {
      calls.push(url);
      return parseTurtle(graphs[url]);
    });
    expect(calls.sort()).toEqual(["https://ex.org/a", "https://ex.org/b"]);
    expect(imported.map((i) => i.url).sort()).toEqual(["https://ex.org/a", "https://ex.org/b"]);
    expect(warnings).toEqual([]);
    expect(quads.some((q) => q.predicate.value.endsWith("#imports"))).toBe(false);
    expect(quads.map((q) => q.subject.value).sort()).toEqual(["https://ex.org/s1", "https://ex.org/s2"]);
  });
});
