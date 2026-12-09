/**
 * External vocabularies the semantic graph viewer can load on demand, so
 * a referenced term such as `schema:CheckAction` or `epcis:SensorReport`
 * can be expanded into its super/subclasses, properties and ranges.
 *
 * Files are fetched from raw.githubusercontent.com: it serves the
 * official source repositories of each vocabulary with permissive CORS
 * (`Access-Control-Allow-Origin: *`), which the publishers' own sites
 * don't all do. If you change a URL to another host, add that host to
 * `connect-src` in staticwebapp.config.json, public/staticwebapp.config.json
 * and index.html (then regenerate api/src/lib/shell.js — see README).
 *
 * Only Turtle is supported (every vocabulary below publishes it). Files
 * are downloaded once per session and only when someone asks for a term
 * of that vocabulary.
 */
export interface ExternalVocabularySource {
  /** Prefix used for CURIEs in the graph, e.g. "schema". */
  prefix: string;
  /** Human name shown in the UI. */
  label: string;
  /** Every namespace IRI the vocabulary's terms are written under. */
  namespaces: string[];
  /** Turtle file with the vocabulary's definitions. */
  url: string;
}

export const EXTERNAL_VOCABULARIES: ExternalVocabularySource[] = [
  {
    prefix: "schema",
    label: "schema.org",
    namespaces: ["https://schema.org/", "http://schema.org/"],
    url: "https://raw.githubusercontent.com/schemaorg/schemaorg/main/data/releases/30.1/schemaorg-current-https.ttl",
  },
  {
    prefix: "gs1",
    label: "GS1 Web Vocabulary",
    namespaces: ["https://gs1.org/voc/", "https://ref.gs1.org/voc/", "http://gs1.org/voc/"],
    url: "https://raw.githubusercontent.com/gs1/WebVoc/master/v1.16/gs1Voc.ttl",
  },
  {
    prefix: "epcis",
    label: "GS1 EPCIS ontology",
    namespaces: ["https://ref.gs1.org/epcis/"],
    url: "https://raw.githubusercontent.com/gs1/EPCIS/master/Ontology/EPCIS.ttl",
  },
  {
    prefix: "cbv",
    label: "GS1 Core Business Vocabulary (CBV)",
    namespaces: ["https://ref.gs1.org/cbv/"],
    url: "https://raw.githubusercontent.com/gs1/EPCIS/master/Ontology/CBV.ttl",
  },
];
