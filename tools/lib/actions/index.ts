// Everything the tools send or change outside the platform: email, Slack, SMS, notifications and
// write-back to HubSpot, Zendesk, QuickBooks and Stripe. Each falls back to the outbox (files) when
// its system is not set up, and every attempt is logged (actionLog).
import { MAIL_SYSTEM } from "./mail.js";
import { registerSystem } from "./registry.js";
import { SLACK_SYSTEM } from "./slack.js";
import { SMS_SYSTEM } from "./sms.js";
export { sendMail, mailProvider, mailConfigured, isEmail, emails, addr, companyDomain, defaultFrom, type Mail, type SendResult, type Meta } from "./mail.js";
export { postSlack, slackConfigured } from "./slack.js";
export { sendSms, smsConfigured, isPhone } from "./sms.js";
export { notify, appLink, NOTIFY_FIELDS, type Who, type Notice } from "./notify.js";
export { hubspotWrite, zendeskWrite, qboWrite, stripeWrite, writesOn, whyNotLive, liveId, type JournalLine } from "./systems.js";
export { logAction, actionLog, firstTime, type ActionLog } from "./log.js";
export { registerSystem, EXTRA_SYSTEMS } from "./registry.js";

registerSystem(MAIL_SYSTEM);
registerSystem(SLACK_SYSTEM);
registerSystem(SMS_SYSTEM);
