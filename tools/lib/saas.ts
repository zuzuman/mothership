// What common SaaS products are for. Used to spot overlaps in the software
// list (FIN-5) and to compare new software requests with what is already paid
// for. Unknown products fall back to their bill category or to the LLM.
export const SAAS: Record<string, { fn: string; also?: string[]; aliases?: string[]; domain?: string }> = {
  miro: { fn: "whiteboard", domain: "miro.com" }, mural: { fn: "whiteboard", domain: "mural.co" }, figjam: { fn: "whiteboard", domain: "figma.com" }, lucidspark: { fn: "whiteboard" }, whimsical: { fn: "whiteboard" },
  figma: { fn: "design", domain: "figma.com" }, canva: { fn: "design", domain: "canva.com" }, sketch: { fn: "design" }, adobe: { fn: "design", aliases: ["creative cloud", "photoshop"] },
  loom: { fn: "video messaging", domain: "loom.com" }, vidyard: { fn: "video messaging", domain: "vidyard.com" }, zoom: { fn: "video calls", domain: "zoom.us" }, "google meet": { fn: "video calls" }, teams: { fn: "video calls", aliases: ["microsoft teams"] },
  slack: { fn: "team chat", domain: "slack.com" }, discord: { fn: "team chat" },
  asana: { fn: "project management", domain: "asana.com" }, "monday.com": { fn: "project management", aliases: ["monday"], domain: "monday.com" }, trello: { fn: "project management" }, clickup: { fn: "project management" }, jira: { fn: "issue tracking", domain: "atlassian.com" }, linear: { fn: "issue tracking", domain: "linear.app" },
  notion: { fn: "docs & wiki", also: ["project management"], domain: "notion.so" }, confluence: { fn: "docs & wiki" }, coda: { fn: "docs & wiki" }, "google workspace": { fn: "email & office", aliases: ["gsuite", "google drive", "gmail"] }, "microsoft 365": { fn: "email & office", aliases: ["office 365"] },
  hubspot: { fn: "crm", also: ["email marketing", "landing pages"], domain: "hubspot.com" }, salesforce: { fn: "crm" }, pipedrive: { fn: "crm" },
  zendesk: { fn: "support desk", also: ["help centre", "live chat"], domain: "zendesk.com" }, intercom: { fn: "website chat", also: ["live chat"], domain: "intercom.com" }, freshdesk: { fn: "support desk" }, "help scout": { fn: "support desk" },
  gong: { fn: "call recording", domain: "gong.io" }, chorus: { fn: "call recording" }, "fireflies": { fn: "call recording" },
  zoominfo: { fn: "sales data", domain: "zoominfo.com" }, apollo: { fn: "sales data" }, "linkedin sales navigator": { fn: "sales data" }, clearbit: { fn: "sales data" },
  mixpanel: { fn: "product analytics", domain: "mixpanel.com" }, amplitude: { fn: "product analytics", domain: "amplitude.com" }, heap: { fn: "product analytics" }, posthog: { fn: "product analytics" }, hotjar: { fn: "heatmaps", domain: "hotjar.com" }, "fullstory": { fn: "heatmaps" },
  typeform: { fn: "forms & surveys", domain: "typeform.com" }, "google forms": { fn: "forms & surveys" }, survicate: { fn: "forms & surveys", domain: "survicate.com" }, surveymonkey: { fn: "forms & surveys" }, tally: { fn: "forms & surveys" },
  docusign: { fn: "e-signature", domain: "docusign.com" }, pandadoc: { fn: "e-signature" }, "dropbox sign": { fn: "e-signature", aliases: ["hellosign"] },
  calendly: { fn: "scheduling", domain: "calendly.com" }, on24: { fn: "webinars", aliases: ["webinar platform"], domain: "on24.com" }, "savvycal": { fn: "scheduling" },
  "1password": { fn: "password manager", domain: "1password.com" }, lastpass: { fn: "password manager" }, bitwarden: { fn: "password manager" },
  github: { fn: "code hosting", domain: "github.com" }, gitlab: { fn: "code hosting" }, bitbucket: { fn: "code hosting" },
  datadog: { fn: "monitoring", domain: "datadoghq.com" }, "new relic": { fn: "monitoring" }, sentry: { fn: "error tracking", domain: "sentry.io" },
  aws: { fn: "cloud hosting", aliases: ["amazon web services"], domain: "aws.amazon.com" }, gcp: { fn: "cloud hosting", aliases: ["google cloud"] }, azure: { fn: "cloud hosting" },
  quickbooks: { fn: "accounting", aliases: ["quickbooks online"], domain: "intuit.com" }, xero: { fn: "accounting" }, stripe: { fn: "payments", domain: "stripe.com" },
  gusto: { fn: "payroll & hr", domain: "gusto.com" }, rippling: { fn: "payroll & hr", domain: "rippling.com" }, lattice: { fn: "performance reviews", domain: "lattice.com" }, "culture amp": { fn: "performance reviews" },
  expensify: { fn: "expenses", domain: "expensify.com" }, ramp: { fn: "expenses" }, brex: { fn: "expenses" },
  grammarly: { fn: "writing assistant", domain: "grammarly.com" }, chatgpt: { fn: "ai assistant", aliases: ["openai"] }, claude: { fn: "ai assistant", aliases: ["anthropic"] },
  airtable: { fn: "database & spreadsheets", domain: "airtable.com" }, smartsheet: { fn: "database & spreadsheets" },
  lucidchart: { fn: "diagramming", domain: "lucid.app" }, "draw.io": { fn: "diagramming", aliases: ["diagrams.net"] }, whimsical_diagrams: { fn: "diagramming" },
  zapier: { fn: "automation", domain: "zapier.com" }, make: { fn: "automation", domain: "make.com" }, "n8n": { fn: "automation" },
  dropbox: { fn: "file sharing", domain: "dropbox.com" }, box: { fn: "file sharing", domain: "box.com" }, wetransfer: { fn: "file sharing" },
  otter: { fn: "meeting notes", aliases: ["otter.ai"], domain: "otter.ai" }, "fathom": { fn: "meeting notes" }, "tl;dv": { fn: "meeting notes", aliases: ["tldv"] },
  mailchimp: { fn: "email marketing", domain: "mailchimp.com" }, klaviyo: { fn: "email marketing" }, brevo: { fn: "email marketing", aliases: ["sendinblue"] }, "activecampaign": { fn: "email marketing" },
  unbounce: { fn: "landing pages" }, instapage: { fn: "landing pages" },
  semrush: { fn: "seo", domain: "semrush.com" }, ahrefs: { fn: "seo", domain: "ahrefs.com" }, moz: { fn: "seo" },
  hootsuite: { fn: "social media", domain: "hootsuite.com" }, buffer: { fn: "social media", domain: "buffer.com" }, "sprout social": { fn: "social media" },
  pitch: { fn: "presentations", domain: "pitch.com" }, gamma: { fn: "presentations", domain: "gamma.app" }, prezi: { fn: "presentations" },
  descript: { fn: "video editing", domain: "descript.com" }, camtasia: { fn: "video editing" },
  toggl: { fn: "time tracking", domain: "toggl.com" }, harvest: { fn: "time tracking", domain: "getharvest.com" }, clockify: { fn: "time tracking" },
  drift: { fn: "live chat" }, "tidio": { fn: "live chat" },
  "outreach": { fn: "sales engagement", domain: "outreach.io" }, salesloft: { fn: "sales engagement" }, lemlist: { fn: "sales engagement" },
  chili_piper: { fn: "scheduling", aliases: ["chili piper"] },
  copilot: { fn: "ai assistant", aliases: ["github copilot"] }, gemini: { fn: "ai assistant" }, perplexity: { fn: "ai assistant" }, jasper: { fn: "ai writing", domain: "jasper.ai" },
  atlassian: { fn: "issue tracking", also: ["docs & wiki"], aliases: ["jira", "confluence"] }, paidly: { fn: "collections automation" },
  "google ads": { fn: "advertising" }, "linkedin ads": { fn: "advertising" },
  webflow: { fn: "website builder", domain: "webflow.com" }, wordpress: { fn: "website builder" }, g2: { fn: "review site", domain: "g2.com" }, capterra: { fn: "review site" },
};

const clean = (s: string) => String(s ?? "").toLowerCase().replace(/https?:\/\/(www\.)?/, "").replace(/\/.*$/, "").trim();

/** Known function of a product, by name, alias or URL domain. `fns` also lists secondary jobs (HubSpot also does email marketing). */
export function saasFunction(nameOrUrl: string): { key: string; fn: string; fns: string[] } | null {
  const s = clean(nameOrUrl);
  if (!s) return null;
  const hit = (key: string, v: (typeof SAAS)[string]) => ({ key, fn: v.fn, fns: [v.fn, ...(v.also ?? [])] });
  for (const [key, v] of Object.entries(SAAS)) {
    if (s === key || s.startsWith(`${key} `) || s.replace(/\s+/g, "") === key.replace(/\s+/g, "") || (v.aliases ?? []).some((a) => s === a || s.includes(a)) || (v.domain && (s === v.domain || s.endsWith(`.${v.domain}`)))) return hit(key, v);
  }
  // First-word match only for one-word product names ("Zoom Pro" -> zoom); "Google Ads" is not "Google Meet".
  for (const [key, v] of Object.entries(SAAS)) if (!/\s/.test(key) && s.split(/[\s.]/)[0] === key && key.length > 3) return hit(key, v);
  return null;
}
