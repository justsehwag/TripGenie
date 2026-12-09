import type { NextConfig } from "next";

// Amplify Hosting does NOT pass console/branch env vars to the Next.js SSR
// runtime Lambda - only to the BUILD step. So we read them here (at build time,
// where Amplify DOES populate process.env) and inline them into the server
// bundle via `env`, making process.env.* resolve at request time in the Lambda.
// See AWS docs: Making environment variables accessible to server-side runtimes.
//
// Non-secret identifiers (Cognito ids) AND server-only provider secrets
// (SerpApi / Google Places keys) are inlined here. The provider secrets are
// read ONLY by server-side code and are never imported by a "use client"
// module, so Next keeps them in the server bundle and they never ship to the
// browser. Do NOT add any value that a client component imports.
const passthrough = [
  "COGNITO_USER_POOL_ID",
  "COGNITO_CLIENT_ID",
  "COGNITO_REGION",
  "BEDROCK_MODEL_ID",
  "BEDROCK_REGION",
  // Server-only provider keys. These are read ONLY by server-side modules
  // (lib/config.ts serpApiKey/googlePlacesApiKey, invoked from server routes
  // and server adapters) and are NEVER imported by a "use client" module, so
  // Next keeps them in the server bundle and they do not reach the browser.
  // Amplify only populates these at build time, so they must be inlined here
  // to resolve at request time in the SSR Lambda (same mechanism as above).
  "SERPAPI_API_KEY",
  "SERPAPI_MONTHLY_SOFT_LIMIT",
  "GOOGLE_PLACES_API_KEY",
  // SearXNG itinerary grounding (server-only; read by lib/config.ts accessors).
  "SEARXNG_BASE_URL",
  "SEARXNG_SECRET_HEADER_NAME",
  "SEARXNG_SECRET_HEADER_VALUE",
  "TRIPGENIE_SEARXNG_ENABLED",
  // Obscura browser extraction (server-only; read by lib/config.ts obscura*
  // accessors, never imported by a "use client" module).
  "TRIPGENIE_OBSCURA_ENABLED",
  "OBSCURA_BASE_URL",
  "OBSCURA_AUTH_TOKEN",
  "OBSCURA_SECRET_HEADER_NAME",
  "OBSCURA_SECRET_HEADER_VALUE",
  "OBSCURA_USER_AGENT_CONTACT",
  "OBSCURA_DOMAIN_DENYLIST_EXTRA",
  "OBSCURA_DOMAIN_INTERVAL_MS",
  "OBSCURA_MAX_CONCURRENCY",
  "OBSCURA_PAGE_TIMEOUT_MS",
  "OBSCURA_MAX_BUDGET_MS",
  "OBSCURA_CACHE_TTL_MS",
  "OBSCURA_BLOCK_TTL_MS",
  // Web-grounded pricing flag (server-only; read by lib/config.ts accessor).
  "TRIPGENIE_WEB_PRICING_ENABLED",
  // Account sync (server-only; DynamoDB tables, Cognito hosted domain, session).
  "TRIPGENIE_TRIPS_TABLE",
  "TRIPGENIE_PROFILES_TABLE",
  "TRIPGENIE_DYNAMO_REGION",
  "TRIPGENIE_APP_ORIGIN",
  "COGNITO_DOMAIN",
  "TRIPGENIE_SESSION_MAX_DAYS",
  // Assistant Bedrock model override (read by lib/assistant/bedrock-tools.ts).
  "TRIPGENIE_ASSISTANT_MODEL_ID",
] as const;

const bakedEnv: Record<string, string> = {};
for (const key of passthrough) {
  const v = process.env[key];
  if (v && v.trim()) bakedEnv[key] = v.trim();
}

const nextConfig: NextConfig = {
  // TripGenie is a serverless-first Next.js App Router app (Req 19.1).
  // AWS edges (Amplify Hosting + CloudFront) wrap this build; no always-on compute.
  reactStrictMode: true,
  env: bakedEnv,
};

export default nextConfig;