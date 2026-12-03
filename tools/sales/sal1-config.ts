// SAL-1 automation settings (a leaf module: no imports, so the engines can use it at load time).
export const SAL1_CONFIG = [
  { key: "sal1_after_hours_reply", label: "SAL-1: after-hours demo and pricing requests", type: "select", default: "approve", options: [{ value: "off", label: "Off" }, { value: "approve", label: "Draft the reply; the SDR approves" }, { value: "auto", label: "Reply at once with the AE's booking link" }], help: "The playbook says the Head of Sales approves what may book onto AE calendars: switch to automatic with her OK." },
  { key: "sal1_non_prospects", label: "SAL-1: students, vendors, competitors, spam, too small", type: "select", default: "approve", options: [{ value: "approve", label: "The SDR confirms each" }, { value: "auto", label: "Handle automatically (template or no reply)" }] },
  { key: "sal1_hot_score", label: "SAL-1: tell the AE at once from this ICP score", type: "number", default: 70, min: 0, max: 100 },
  { key: "sal1_slack_channel", label: "SAL-1: Slack channel for new leads", type: "text", default: "#inbound-leads" },
  { key: "sal1_booking_links", label: "SAL-1: booking link per account executive (one per line, Name: https://...)", type: "textarea", default: "" },
];
