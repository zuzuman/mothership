// Every dataset and document of the data room, with the live system it comes from. One registry for the
// hub (lib/data/hub.ts), the Data & connections page and `npm run connections`.
//
// Order for each dataset: its live system(s) -> derived from live rows (derive.ts) -> the data room export
// (platform/data/room) -> missing. A configured system that fails never blanks a screen: the export is used and
// the page says why.
import { API_SOURCES, CONNECTORS, PING, SETUP, hubspot, quickbooks, stripe, zendesk } from "./connectors.js";
import { g2, hubspotMore, notion, stripeMore, zendeskMore } from "./connectors-more.js";
import { drive, ga4, googleConfigured } from "./google.js";

type Connector = { name: string; configured: () => boolean };
export type Loader = { connector: Connector; load: () => Promise<any[]> };

/** dataset -> live loaders (merged when several systems hold part of it). */
export const SOURCES: Record<string, { connectors: Loader[]; merge?: (parts: { name: string; rows: any[] }[]) => any[] }> = {
  ...API_SOURCES,
  customers: { connectors: [{ connector: hubspotMore, load: () => hubspotMore.customers() }] },
  contracts: { connectors: [{ connector: stripeMore, load: () => stripeMore.contracts() }] },
  // Deals with their close-date history (slipped dates), replacing the plain HubSpot loader.
  opportunities: { connectors: [{ connector: hubspotMore, load: () => hubspotMore.opportunities() }] },
  nps: { connectors: [{ connector: hubspotMore, load: () => hubspotMore.nps() }] },
  blog_posts: { connectors: [{ connector: hubspotMore, load: () => hubspotMore.blogPosts() }] },
  reviews: { connectors: [{ connector: g2, load: () => g2.reviews() }] },
};

/**
 * Datasets built from other datasets. `from` lists the inputs; when any input came from a live system the
 * dataset is rebuilt from it (hub.ts), otherwise the export is kept and compared with the rebuild.
 */
export const DERIVED: Record<string, { from: string[]; system: string; how: string }> = {
  arr_movements: { from: ["contracts"], system: "Stripe (derived)", how: "ARR in force per customer at each month end, from the contract terms" },
  tickets_monthly: { from: ["tickets", "customers"], system: "Zendesk (derived)", how: "volume, first response in business hours, SLA met and CSAT per month, from the tickets" },
  marketing_spend: { from: ["vendor_bills"], system: "QuickBooks (derived)", how: "marketing programme bills by vendor -> channel (Google Ads = paid search, LinkedIn Ads = paid social, ...)" },
  web_funnel: { from: ["leads", "opportunities"], system: "GA4 + HubSpot (derived)", how: "sessions from Google Analytics; leads, deals created and deals won by channel from HubSpot" },
};

/** Live sources of documents (policies, templates, battlecards, proposals). */
export const DOC_SOURCES = [
  { connector: drive, load: () => drive.docs() },
  { connector: notion, load: () => notion.docs() },
  { connector: zendeskMore, load: () => zendeskMore.macroDoc() },
];

const ga4Status = { name: "Google Analytics", configured: () => ga4.configured() };
export const ALL_CONNECTORS: Connector[] = [...CONNECTORS, ga4Status, drive, notion, g2];
export const ALL_PING: Record<string, () => Promise<unknown>> = { ...PING, "Google Analytics": () => ga4.ping(), "Google Drive": () => drive.ping(), Notion: () => notion.ping(), G2: () => g2.ping() };
export const ALL_SETUP: Record<string, string> = {
  ...SETUP,
  HubSpot: `${SETUP.HubSpot}; also companies (customers), feedback submissions (NPS: crm.objects.feedback_submissions.read) and CMS blog posts (content)`,
  Stripe: `${SETUP.Stripe}; also subscriptions, schedules and prices (contracts)`,
  "Google Analytics": "GA4_PROPERTY_ID + Google credentials (GOOGLE_SERVICE_ACCOUNT_JSON, or GOOGLE_REFRESH_TOKEN + GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET); the property shared with that account",
  "Google Drive": "GOOGLE_DRIVE_FOLDER_ID (the folder with the policies, templates/, proposals/ and battlecards) + Google credentials",
  Notion: "NOTION_TOKEN (internal integration) + NOTION_ROOT_PAGE_ID, if the documents live in Notion instead of Drive",
  G2: "G2_API_TOKEN + G2_PRODUCTS (Ledgerline=<id>,Billwright=<id>,...); competitor reviews need G2 syndication access",
};
export { googleConfigured, hubspot, quickbooks, stripe, zendesk };
