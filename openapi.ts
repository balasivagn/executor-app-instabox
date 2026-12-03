import type { OpenapiToolNamesOptions } from "apps/openapi";

// Only `apiKey` is declared. Every route an API key can call lists it, so the
// session-only routes (key management, billing, sessions, vault admin) are left out
// instead of becoming tools that always fail with 403.
export const instaboxOpenapiOptions = {
  source: { url: "https://api.instabox.sh/v1/openapi.json" },
  allowedOrigin: "https://api.instabox.sh",
  securitySchemes: {
    apiKey: {
      type: "apiKey",
      in: "header",
      name: "X-API-Key",
    },
  },
  methods: {
    apiKey: [
      {
        scheme: "apiKey",
        field: "token",
        part: "value",
        prefix: "",
      },
    ],
  },
  oauth: [],
} satisfies OpenapiToolNamesOptions;
