/**
 * Structured-data validator (pure functions, no I/O). Rule seo.structured_data feeds it the JSON-LD the crawler stored.
 * Required properties follow the Search Gallery documentation for the types the spec lists; "a|b" means any one of them.
 * Eligibility (FAQPage and HowTo no longer in the gallery) is NOT decided here: it comes from the schema_types table.
 */

export const REQUIRED = {
  Organization: ["name", "url"],
  Article: ["headline", "author", "datePublished"],
  Product: ["name", "offers|review|aggregateRating"],
  LocalBusiness: ["name", "address"],
  BreadcrumbList: ["itemListElement"],
  Review: ["itemReviewed", "reviewRating", "author"],
  Event: ["name", "startDate", "location"],
  VideoObject: ["name", "thumbnailUrl", "uploadDate"],
  QAPage: ["mainEntity"],
  JobPosting: ["title", "datePosted", "hiringOrganization"],
};

const LOCAL_BUSINESS_SUBTYPES = ["Restaurant", "Store", "Dentist", "Physician", "LegalService", "ProfessionalService", "RealEstateAgent", "AutoRepair", "FinancialService"];
const ALIASES = {
  BlogPosting: "Article", NewsArticle: "Article", TechArticle: "Article", ScholarlyArticle: "Article",
  Corporation: "Organization", NGO: "Organization", EducationalOrganization: "Organization", OnlineBusiness: "Organization",
  ...Object.fromEntries(LOCAL_BUSINESS_SUBTYPES.map((t) => [t, "LocalBusiness"])),
};
export const ORGANIZATION_LIKE = new Set(["Organization", "LocalBusiness", ...Object.keys(ALIASES).filter((k) => ["Organization", "LocalBusiness"].includes(ALIASES[k]))]);

export const canonicalType = (type) => ALIASES[type] || type;

/** "https://schema.org/Product" -> "Product". */
export const bareType = (t) => String(t || "").trim().replace(/^https?:\/\/schema\.org\//i, "").replace(/^schema:/i, "");

export function nodeTypes(node) {
  const t = node?.["@type"];
  return (Array.isArray(t) ? t : t ? [t] : []).map(bareType).filter(Boolean);
}

/** Every typed top-level node of a parsed JSON-LD value, expanding arrays and @graph. */
export function flattenJsonLd(value, out = []) {
  if (Array.isArray(value)) {
    for (const v of value) flattenJsonLd(v, out);
  } else if (value && typeof value === "object") {
    if (Array.isArray(value["@graph"])) flattenJsonLd(value["@graph"], out);
    if (nodeTypes(value).length) out.push(value);
  }
  return out;
}

/** Parses raw <script type=application/ld+json> bodies. Invalid JSON is reported, never thrown. */
export function parseJsonLdBlocks(blocks) {
  const objects = [];
  const errors = [];
  blocks.forEach((raw, index) => {
    const text = String(raw || "").trim();
    if (!text) return errors.push({ block: index, message: "Empty JSON-LD block", snippet: "" });
    try {
      objects.push(JSON.parse(text));
    } catch (err) {
      errors.push({ block: index, message: err.message, snippet: text.slice(0, 120) });
    }
  });
  return { objects, errors };
}

export const hasValue = (v) => {
  if (v == null) return false;
  if (typeof v === "string") return v.trim() !== "";
  if (Array.isArray(v)) return v.some(hasValue);
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
};

/** Required properties missing from one node for one canonical type ("a|b" entries mean any one of a, b). */
export function missingProps(node, type) {
  const required = REQUIRED[type] || [];
  return required.filter((req) => !req.split("|").some((prop) => hasValue(node?.[prop])));
}

/** One entry per (node, type) the validator has rules for: {type, declared, missing}. */
export function validateNodes(nodes) {
  const out = [];
  for (const node of nodes) {
    for (const declared of nodeTypes(node)) {
      const type = canonicalType(declared);
      if (!REQUIRED[type]) continue;
      out.push({ type, declared, missing: missingProps(node, type) });
    }
  }
  return out;
}

/** Distinct declared types across nodes. */
export const typesOf = (nodes) => [...new Set(nodes.flatMap(nodeTypes))];

export const hasOrganizationOrWebsite = (types) => types.some((t) => t === "WebSite" || ORGANIZATION_LIKE.has(t));
