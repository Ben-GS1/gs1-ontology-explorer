import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseTurtle } from "../rdf";
import { validate } from "../shaclEngine";
import {
  findWhereBrace,
  injectPrebinding,
  prebindableVariables,
  SPARQL_CONSTRAINT_COMPONENT,
} from "../sparqlConstraints";
import { pickMessage } from "../messages";

const fixture = (name: string) =>
  readFileSync(
    fileURLToPath(new URL(`./fixtures/sparql/${name}`, import.meta.url)),
    "utf-8",
  );

/** Expected values cross-checked with pyshacl 0.40 (advanced=True) on the same files. */
async function runCase(name: string, languages?: string[]) {
  const shapes = parseTurtle(fixture(`${name}.shapes.ttl`));
  const data = parseTurtle(fixture(`${name}.data.ttl`));
  return validate(shapes, data, { languages });
}

describe("query rewriting", () => {
  it("finds the WHERE brace, skipping prefixes, strings, comments and SELECT expressions", () => {
    const q = `PREFIX ex: <http://ex.org/a#b>
      # a comment with { braces }
      SELECT $this (IF(?a < 3, "{x}", '}') AS ?y) WHERE { $this ex:p ?a }`;
    expect(q[findWhereBrace(q)]).toBe("{");
    expect(q.slice(findWhereBrace(q))).toBe("{ $this ex:p ?a }");
  });

  it("inserts the pre-binding pattern inside the WHERE group, or wraps a sub-SELECT", () => {
    const plain = injectPrebinding(
      "SELECT $this WHERE { FILTER(isBlank($this)) }",
      ["this"],
    );
    expect(plain).toMatch(
      /WHERE \{ GRAPH <urn:x-shacl:bind> \{ <urn:x-shacl:focus> <urn:x-shacl:this> \?this \. \}\s+FILTER/,
    );
    const sub = injectPrebinding(
      "SELECT $this WHERE { SELECT $this WHERE { $this ?p ?o } }",
      ["this"],
    );
    expect(sub).toMatch(
      /WHERE \{ GRAPH <urn:x-shacl:bind> .*\. \} \{ SELECT \$this WHERE \{ \$this \?p \?o \} \} \}$/,
    );
  });

  it("detects which special variables a query uses", () => {
    expect(
      prebindableVariables(
        "SELECT $this WHERE { GRAPH $shapesGraph { $currentShape ?p ?o } }",
      ),
    ).toEqual(["this", "currentShape", "shapesGraph"]);
    expect(prebindableVariables("SELECT ?thisOne WHERE {}")).toEqual([]);
  });
});

describe("SHACL-SPARQL constraints (sh:sparql)", () => {
  it("pre-binds blank-node focus nodes, so isBlank($this) works", async () => {
    const r = await runCase("blank");
    expect(r.conforms).toBe(false);
    expect(r.results).toHaveLength(1);
    expect(r.results[0].message).toBe("Entry needs an ex:id");
    expect(r.results[0].sourceConstraintComponent).toBe(
      SPARQL_CONSTRAINT_COMPONENT,
    );
    expect(r.sparqlConstraintCount).toBe(1);
    expect(r.engineWarnings).toEqual([]);
  });

  it("picks the message in the preferred language", async () => {
    const r = await runCase("blank", ["de-CH"]);
    expect(r.results[0].message).toBe("Eintrag braucht ex:id");
  });

  it("runs property-shape constraints on the parent's focus nodes with $PATH substituted", async () => {
    const r = await runCase("path");
    const rows = r.results.map((x) => [x.focusNode, x.value, x.message]).sort();
    expect(rows).toEqual([
      [
        "http://example.org/o1",
        "20",
        "Value 20 on http://example.org/o1 is above 10",
      ],
      [
        "http://example.org/o2",
        "11",
        "Value 11 on http://example.org/o2 is above 10",
      ],
    ]);
    expect(r.results[0].path).toBe(
      "(<http://example.org/a> | <http://example.org/b>)",
    );
  });

  it("supports aggregates and takes the severity from the shape", async () => {
    const r = await runCase("aggregate");
    expect(r.results).toHaveLength(1);
    expect(r.results[0]).toMatchObject({
      focusNode: "http://example.org/e1",
      severity: "Warning",
      message: "ILMD with 2 identifiers",
      value: "http://example.org/e1", // node shape: value defaults to the focus node
    });
    expect(r.counts.warnings).toBe(1);
  });

  it("uses a ?message binding (TopBraid behaviour; pyshacl prefers sh:message) and skips deactivated constraints", async () => {
    const r = await runCase("message");
    expect(r.results.map((x) => x.message)).toEqual(["bad code NOPE"]);
    expect(r.sparqlConstraintCount).toBe(1);
  });

  it("binds $currentShape and $shapesGraph", async () => {
    const shapes =
      parseTurtle(`@prefix sh: <http://www.w3.org/ns/shacl#> . @prefix ex: <http://example.org/> .
      ex:S a sh:NodeShape ; sh:targetClass ex:Item ; ex:limit 3 ;
        sh:sparql [ sh:select """SELECT $this WHERE { GRAPH $shapesGraph { $currentShape <http://example.org/limit> ?lim }
                                  $this <http://example.org/qty> ?q . FILTER ( ?q > ?lim ) }""" ] .`);
    const data = parseTurtle(
      `@prefix ex: <http://example.org/> . ex:i1 a ex:Item ; ex:qty 5 . ex:i2 a ex:Item ; ex:qty 2 .`,
    );
    const r = await validate(shapes, data);
    expect(r.results.map((x) => x.focusNode)).toEqual([
      "http://example.org/i1",
    ]);
  });

  it("reports a broken query as an engine warning and still runs the rest", async () => {
    const shapes =
      parseTurtle(`@prefix sh: <http://www.w3.org/ns/shacl#> . @prefix ex: <http://example.org/> .
      ex:S a sh:NodeShape ; sh:targetClass ex:Item ;
        sh:property [ sh:path ex:qty ; sh:maxCount 1 ] ;
        sh:sparql [ sh:name "BROKEN" ; sh:select "SELECT $this WHERE { $this ex:undeclaredPrefix ?x }" ] .`);
    const data = parseTurtle(
      `@prefix ex: <http://example.org/> . ex:i1 a ex:Item ; ex:qty 1 , 2 .`,
    );
    const r = await validate(shapes, data);
    expect(r.engineWarnings).toHaveLength(1);
    expect(r.engineWarnings[0]).toMatch(/"BROKEN".*could not be evaluated/);
    expect(r.results).toHaveLength(1); // the Core maxCount violation
    expect(r.sparqlConstraintCount).toBe(0);
  });

  it("with sparql: false, skips sh:sparql with a warning as before", async () => {
    const shapes = parseTurtle(fixture("blank.shapes.ttl"));
    const data = parseTurtle(fixture("blank.data.ttl"));
    const r = await validate(shapes, data, { sparql: false });
    expect(r.results).toHaveLength(0);
    expect(r.engineWarnings).toHaveLength(1);
    expect(r.sparqlConstraintCount).toBe(0);
  });
});

describe("pickMessage", () => {
  const msgs = [
    { value: "Hallo", language: "de" },
    { value: "Hello", language: "en" },
    { value: "plain" },
  ];
  it("prefers the requested language, then English, then untagged", () => {
    expect(pickMessage(msgs, ["de"])).toBe("Hallo");
    expect(pickMessage(msgs, ["fr"])).toBe("Hello");
    expect(
      pickMessage(
        [{ value: "plain" }, { value: "Salut", language: "fr" }],
        ["it"],
      ),
    ).toBe("plain");
    expect(pickMessage([], ["de"])).toBeUndefined();
  });
});
