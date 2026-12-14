import { describe, expect, it } from "vitest";
import { findShaclArtifacts } from "@/lib/shaclAdapter";
import { resolveVersionTag } from "@/lib/registryClient";
import type { Artifact, DomainEntry } from "@/types/registry";

const BASE = "https://ref.gs1.ch/voc/rail";
const SRC = "https://gs1-switzerland.github.io/WebOntology";

function shacl(status: Artifact["status"], urlPrefix: string, sourcePrefix: string, file: string): Artifact {
  return {
    url: `${BASE}/${urlPrefix}${file}`,
    source: `${SRC}/${sourcePrefix}/sectors/h/rail/shacl/${file}`,
    mediaType: "application/schema+json",
    kind: "shacl",
    label: file,
    version: "1.0.0",
    status,
  } as Artifact;
}

// Ordered as generate-manifest.mjs writes it: current, staging, then
// deprecated versions most recent first.
const rail: DomainEntry = {
  slug: "rail",
  labelKey: "domain.rail",
  label: "Rail",
  description: "",
  artifacts: [
    shacl("current", "", "current", "Rail-SHACL.json"),
    shacl("staging", "staging/", "stage", "Rail-SHACL.json"),
    shacl("deprecated", "versions/v1.2.0/", "versions/v1.2.0", "Rail-SHACL.json"),
    shacl("deprecated", "versions/v1.2.0/", "versions/v1.2.0", "Rail-EPCIS-SHACL-Generic.json"),
    shacl("deprecated", "versions/v1.1.0/", "versions/v1.1.0", "Rail-SHACL.json"),
  ],
} as DomainEntry;

const onlyCurrent: DomainEntry = { ...rail, artifacts: [rail.artifacts[0]] } as DomainEntry;

describe("resolveVersionTag", () => {
  it("is undefined for current and staging, whatever tag is passed", () => {
    expect(resolveVersionTag(rail, "current", "v1.1.0")).toBeUndefined();
    expect(resolveVersionTag(rail, "staging")).toBeUndefined();
  });

  it("keeps an explicit deprecated tag", () => {
    expect(resolveVersionTag(rail, "deprecated", "v1.1.0")).toBe("v1.1.0");
  });

  it("defaults a missing deprecated tag to the most recent deprecated version", () => {
    expect(resolveVersionTag(rail, "deprecated")).toBe("v1.2.0");
  });

  it("is undefined when the domain has no deprecated versions", () => {
    expect(resolveVersionTag(onlyCurrent, "deprecated")).toBeUndefined();
  });
});

describe("findShaclArtifacts", () => {
  it("finds the most recent deprecated version's SHACL files when no tag is given (was: none at all)", () => {
    const found = findShaclArtifacts(rail, "deprecated");
    expect(found.map((a) => a.label).sort()).toEqual(["Rail-EPCIS-SHACL-Generic.json", "Rail-SHACL.json"]);
    expect(found.every((a) => a.url.includes("/versions/v1.2.0/"))).toBe(true);
  });

  it("finds only the requested deprecated version's files", () => {
    const found = findShaclArtifacts(rail, "deprecated", "v1.1.0");
    expect(found).toHaveLength(1);
    expect(found[0].source).toContain("/versions/v1.1.0/");
  });

  it("is unchanged for current and staging", () => {
    expect(findShaclArtifacts(rail, "current").map((a) => a.source)).toEqual([rail.artifacts[0].source]);
    expect(findShaclArtifacts(rail, "staging").map((a) => a.source)).toEqual([rail.artifacts[1].source]);
  });
});
