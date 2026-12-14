import type { Quad } from "n3";

export const OWL_IMPORTS = "http://www.w3.org/2002/07/owl#imports";

/**
 * Loads one owl:imports target and returns its triples. Supplied by the
 * host app (fetching, CORS handling, url→file mapping are its business);
 * this module only walks the imports.
 */
export type ImportGraphLoader = (url: string) => Promise<Quad[]>;

export interface ImportedGraph {
  url: string;
  /** Triples contributed by this import (before de-duplication against the rest of the graph). */
  tripleCount: number;
}

export interface ResolvedImports {
  /** The shapes graph with every loadable import merged in and every owl:imports triple removed. */
  quads: Quad[];
  imported: ImportedGraph[];
  /** One entry per import that could not be loaded — never silently dropped. */
  warnings: string[];
}

/** True if the graph declares any owl:imports. */
export function hasOwlImports(quads: Quad[]): boolean {
  return quads.some((q) => q.predicate.value === OWL_IMPORTS && q.object.termType === "NamedNode");
}

/**
 * Resolves owl:imports in a shapes graph (SHACL §3.1: a validator should
 * include the graphs a shapes graph imports), transitively and each URL
 * at most once, so cycles terminate.
 *
 * Done here, before validation, rather than through rdf-validate-shacl's
 * own `importGraph` hook: that hook only feeds the Core engine, so
 * SHACL-SPARQL constraints and the coverage report would not see the
 * imported shapes — and without a hook the engine throws ("importGraph
 * parameter is required to load owl:imports") and nothing is validated.
 * The owl:imports triples are removed from the result so the engine never
 * tries to load anything itself.
 *
 * Without a loader, or when a load fails, the remaining graph is still
 * returned and a warning names each import that was NOT included: the
 * user must see that the validation ran with fewer shapes than the file
 * declares, not get a silent "conforms".
 */
export async function resolveOwlImports(
  shapeQuads: Quad[],
  loader: ImportGraphLoader | undefined,
  maxImports = 20
): Promise<ResolvedImports> {
  const merged: Quad[] = [];
  const imported: ImportedGraph[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();

  const takeGraph = (quads: Quad[]): string[] => {
    const next: string[] = [];
    for (const q of quads) {
      if (q.predicate.value === OWL_IMPORTS) {
        if (q.object.termType === "NamedNode" && !seen.has(q.object.value)) {
          seen.add(q.object.value);
          next.push(q.object.value);
        }
        continue;
      }
      merged.push(q);
    }
    return next;
  };

  let queue = takeGraph(shapeQuads);
  while (queue.length > 0) {
    const batch = queue;
    queue = [];
    const loaded = await Promise.all(
      batch.map(async (url) => {
        if (!loader) return { url, error: "no import loader configured" };
        if (imported.length >= maxImports) return { url, error: `more than ${maxImports} imports — stopped` };
        try {
          return { url, quads: await loader(url) };
        } catch (err) {
          return { url, error: err instanceof Error ? err.message : String(err) };
        }
      })
    );
    for (const result of loaded) {
      if ("quads" in result && result.quads) {
        imported.push({ url: result.url, tripleCount: result.quads.length });
        queue.push(...takeGraph(result.quads));
      } else {
        warnings.push(
          `The shapes import (owl:imports) "${result.url}" could not be loaded (${result.error}). ` +
            `Validation ran WITHOUT the shapes it contains.`
        );
      }
    }
  }

  return { quads: merged, imported, warnings };
}
