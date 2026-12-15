/**
 * Starting points for well-known third-party APIs.
 *
 * Quotas and prices come from each provider's public documentation (checked
 * December 2026; `source` links to it). Latency and error rates are not
 * published, so those are rough typical figures to adjust. Real accounts often
 * have different limits: providers raise quotas on request.
 */
import type { ExternalConfig } from "@/engine/types";

export interface Provider {
  id: string;
  name: string;
  /** What the call does, shown under the picker. */
  use: string;
  config: ExternalConfig;
  /** Plain-language note on where the numbers come from. */
  note: string;
  source: string;
}

export const PROVIDERS: Provider[] = [
  {
    id: "stripe",
    name: "Stripe API",
    use: "Payments: create and confirm charges",
    config: { latencyMs: 300, errorRate: 0.002, quotaRps: 100, retries: 2, pricePerMillion: 0 },
    note: "Live-mode limit of 100 requests/s per account (most endpoints 25/s). Stripe charges per payment, not per call.",
    source: "https://docs.stripe.com/rate-limits",
  },
  {
    id: "google-geocoding",
    name: "Google Geocoding API",
    use: "Maps: turn addresses into coordinates",
    config: { latencyMs: 120, errorRate: 0.001, quotaRps: 50, retries: 1, pricePerMillion: 5000 },
    note: "3,000 queries per minute (50/s). Around $5 per 1,000 calls, less at high volume.",
    source: "https://developers.google.com/maps/documentation/geocoding/usage-and-billing",
  },
  {
    id: "sendgrid",
    name: "SendGrid Mail Send",
    use: "Email: send transactional mail",
    config: { latencyMs: 200, errorRate: 0.002, quotaRps: 10000, retries: 2, pricePerMillion: 0 },
    note: "Up to 10,000 requests/s to Mail Send. Billed by monthly plan, not per call.",
    source: "https://www.twilio.com/docs/sendgrid/for-developers/sending-email/v3-mail-send-faq",
  },
  {
    id: "twilio-sms",
    name: "Twilio SMS",
    use: "SMS: send a text message",
    config: { latencyMs: 250, errorRate: 0.005, quotaRps: 0, retries: 1, pricePerMillion: 8300 },
    note: "Limited by concurrent requests per account rather than a published rate (set a quota if you know yours). $0.0083 per US segment plus carrier fees.",
    source: "https://www.twilio.com/en-us/sms/pricing/us",
  },
];

export const providerById = (id: string) => PROVIDERS.find((p) => p.id === id);
