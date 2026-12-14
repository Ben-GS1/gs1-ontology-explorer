export * from "./types";
export * from "./rdf";
export * from "./shaclEngine";
export * from "./inferShapes";
export * from "./detectDomain";
export * from "./entailment";
export * from "./coverage";
export * from "./epcisSchema";
export * from "./messages";
export * from "./owlImports";
export * from "./shapeSource";
export {
  evaluateSparqlConstraints,
  extractSparqlConstraints,
  hasSparqlConstraints,
  injectPrebinding,
  findWhereBrace,
  loadOxigraph,
  SPARQL_CONSTRAINT_COMPONENT,
  type SparqlConstraintDef,
  type SparqlEvaluation,
  type SparqlEvaluationOptions,
} from "./sparqlConstraints";
