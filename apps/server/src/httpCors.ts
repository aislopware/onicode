import {
  CLIENT_VERSION_HEADER,
  MIN_CLIENT_VERSION_HEADER,
  ORCHESTRATION_PROTOCOL_HEADER,
  SERVER_VERSION_HEADER,
} from "@onicode/contracts";

export const apiCorsAllowedMethods = ["GET", "POST", "OPTIONS"] as const;
export const apiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "range",
  "content-encoding",
  "if-none-match",
  "if-modified-since",
  ORCHESTRATION_PROTOCOL_HEADER,
  CLIENT_VERSION_HEADER,
] as const;
export const apiCorsExposedHeaders = [
  "accept-ranges",
  "content-range",
  "etag",
  SERVER_VERSION_HEADER,
  MIN_CLIENT_VERSION_HEADER,
] as const;

/** MCP refuses every browser Origin with 403, so the CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";
