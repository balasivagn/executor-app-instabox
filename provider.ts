import { defineProvider, object, secrets, string } from "apps";

export const INSTABOX_API_BASE = "https://api.instabox.sh";

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

export const instabox = defineProvider({
  name: "InstaBox",
  hosts: ["api.instabox.sh"],
  auth: {
    apiKey: secrets({
      label: "API key",
      guide:
        "Create an InstaBox API key with `instabox keys create --name executor` or at https://dashboard.instabox.sh/api-keys. Keys start with `ibk_`.",
      fields: object({
        token: string({
          minLength: 1,
          title: "InstaBox API key",
          description:
            "Starts with ibk_. Personal keys default to machines:read/write/delete and images:read; add images:write/delete for snapshot management.",
        }),
      }),
    }),
  },
  async health({ account, fetch, signal }) {
    const res = await fetch(`${INSTABOX_API_BASE}/v1/me`, {
      method: "GET",
      headers: { "X-API-Key": `${account.fields.token}`, Accept: "application/json" },
      redirect: "manual",
      signal,
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error("InstaBox API key check received an unexpected redirect.");
    }
    // Messages depend on the status only: upstream bodies could echo the key.
    if (!res.ok) {
      if (res.status === 401) {
        throw new Error("InstaBox rejected this API key (HTTP 401). It may be wrong, expired or revoked.");
      }
      if (res.status === 403) {
        throw new Error("InstaBox denied permission for this API key (HTTP 403).");
      }
      throw new Error(`InstaBox API key check failed (HTTP ${res.status || "network"}).`);
    }
    const body: unknown = await res.json().catch(() => undefined);
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new Error("InstaBox returned an unreadable response to the API key check.");
    }
    const me = body as Record<string, unknown>;
    if (me.disabled === true) throw new Error("This InstaBox account is disabled.");

    const id = typeof me.userId === "number" && Number.isFinite(me.userId) ? String(me.userId) : text(me.userId);
    const login = text(me.login);
    const displayName = text(me.name) ?? login;
    const email = text(me.email);
    return {
      accountInfo: {
        ...(id ? { externalId: id } : {}),
        ...(displayName ? { displayName } : {}),
        ...(login ? { username: login } : {}),
        ...(email ? { email } : {}),
      },
    };
  },
});
