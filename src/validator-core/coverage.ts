import type { Quad } from "n3";
import type { ShapeCoverage, ShapeCoverageEntry } from "./types";

const SH = "http://www.w3.org/ns/shacl#";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const RDFS_SUBCLASSOF = "http://www.w3.org/2000/01/rdf-schema#subClassOf";
const CLASS_TYPES = new Set(["http://www.w3.org/2000/01/rdf-schema#Class", "http://www.w3.org/2002/07/owl#Class"]);

const TARGET_PREDICATES = {
  targetClass: SH + "targetClass",
  targetNode: SH + "targetNode",
  targetSubjectsOf: SH + "targetSubjectsOf",
  targetObjectsOf: SH + "targetObjectsOf",
} as const;
type TargetKind = keyof typeof TARGET_PREDICATES | "implicitClass";

/**
 * Determines, per shape that declares a target, how many focus nodes that
 * target selects in the data graph — mirroring rdf-validate-shacl's own
 * Shape.getTargetNodes() (subclass closure taken from the *data* graph,
 * implicit class targets from the shapes graph).
 *
 * This is the only way to tell "the data conforms" apart from "nothing
 * was checked": SHACL reports conforms=true both when every focus node
 * passes and when there are no focus nodes at all. A UI that shows
 * "✓ Data conforms" for the second case is lying by omission.
 */
export function computeShapeCoverage(shapeQuads: Quad[], dataQuads: Quad[]): ShapeCoverage {
  // --- index the data graph ---
  const instancesByClass = new Map<string, Set<string>>();
  const subClassesOf = new Map<string, Set<string>>();
  const subjectsByPredicate = new Map<string, Set<string>>();
  const objectsByPredicate = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, k: string, v: string) => {
    if (!m.has(k)) m.set(k, new Set());
    m.get(k)!.add(v);
  };
  for (const q of dataQuads) {
    const s = q.subject.value;
    const p = q.predicate.value;
    const o = q.object.termType === "Literal" ? `"${q.object.value}"` : q.object.value;
    add(subjectsByPredicate, p, s);
    add(objectsByPredicate, p, o);
    if (p === RDF_TYPE) add(instancesByClass, q.object.value, s);
    if (p === RDFS_SUBCLASSOF) add(subClassesOf, q.object.value, s);
  }

  const instancesOf = (cls: string): Set<string> => {
    const result = new Set<string>();
    const seen = new Set<string>();
    const stack = [cls];
    while (stack.length) {
      const c = stack.pop()!;
      if (seen.has(c)) continue;
      seen.add(c);
      for (const i of instancesByClass.get(c) ?? []) result.add(i);
      for (const sub of subClassesOf.get(c) ?? []) stack.push(sub);
    }
    return result;
  };

  // --- collect shapes and their targets from the shapes graph ---
  const targetsByShape = new Map<string, Array<{ kind: TargetKind; value: string }>>();
  const names = new Map<string, string>();
  const deactivated = new Set<string>();
  const isClassInShapes = new Set<string>();
  const isShape = new Set<string>();
  for (const q of shapeQuads) {
    const s = q.subject.value;
    const p = q.predicate.value;
    for (const [kind, pred] of Object.entries(TARGET_PREDICATES) as Array<[TargetKind, string]>) {
      if (p === pred) {
        if (!targetsByShape.has(s)) targetsByShape.set(s, []);
        targetsByShape.get(s)!.push({ kind, value: q.object.value });
      }
    }
    if (p === SH + "name" && !names.has(s)) names.set(s, q.object.value);
    if (p === SH + "deactivated" && q.object.value === "true") deactivated.add(s);
    if (p === RDF_TYPE && CLASS_TYPES.has(q.object.value)) isClassInShapes.add(s);
    if (p === RDF_TYPE && (q.object.value === SH + "NodeShape" || q.object.value === SH + "PropertyShape")) isShape.add(s);
  }
  for (const s of isClassInShapes) {
    if (isShape.has(s)) {
      if (!targetsByShape.has(s)) targetsByShape.set(s, []);
      targetsByShape.get(s)!.push({ kind: "implicitClass", value: s });
    }
  }

  // --- evaluate ---
  const shapes: ShapeCoverageEntry[] = [];
  const allFocus = new Set<string>();
  for (const [shape, targets] of targetsByShape) {
    if (deactivated.has(shape)) continue;
    const focus = new Set<string>();
    for (const t of targets) {
      const nodes =
        t.kind === "targetClass" || t.kind === "implicitClass"
          ? instancesOf(t.value)
          : t.kind === "targetNode"
            ? new Set([t.value])
            : t.kind === "targetSubjectsOf"
              ? (subjectsByPredicate.get(t.value) ?? new Set<string>())
              : (objectsByPredicate.get(t.value) ?? new Set<string>());
      for (const n of nodes) focus.add(n);
    }
    for (const n of focus) allFocus.add(n);
    shapes.push({
      shape,
      name: names.get(shape),
      targets: targets.map((t) => ({ kind: t.kind, value: t.value })),
      focusNodeCount: focus.size,
    });
  }

  shapes.sort((a, b) => a.focusNodeCount - b.focusNodeCount || a.shape.localeCompare(b.shape));
  return {
    shapes,
    totalShapes: shapes.length,
    matchedShapes: shapes.filter((s) => s.focusNodeCount > 0).length,
    totalFocusNodes: allFocus.size,
  };
}
