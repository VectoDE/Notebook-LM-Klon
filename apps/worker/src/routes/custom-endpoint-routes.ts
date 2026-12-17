/**
 * Eigener OpenAI-kompatibler Endpunkt je Nutzer (BYOM, Issue #247).
 *
 * - GET    /api/v1/providers/custom        gespeicherte Adresse und Modelle (ohne Schlüssel)
 * - PUT    /api/v1/providers/custom        Adresse und Modelle speichern (HTTPS + Allowlist)
 * - DELETE /api/v1/providers/custom        Adresse und zugehörigen Schlüssel löschen
 * - POST   /api/v1/providers/custom/test   Verbindungstest (GET /models am Endpunkt)
 *
 * Der Schlüssel selbst wird über `PUT /api/v1/keys/custom` verschlüsselt gespeichert und
 * verlässt den Server nie, auch nicht in Fehlermeldungen. Er ist per Associated Data an den
 * Origin des Endpunkts gebunden; wechselt der Origin, wird er gelöscht und muss neu
 * eingegeben werden.
 */

import { createProblemDetails, z } from "@notebook-lm/shared";
import { type Context, Hono } from "hono";
import { csrfProtection } from "@/middleware/index.js";
import { OpenAiCompatibleProvider } from "@/providers/index.js";
import type { BatchStatement, DatabaseAdapter } from "@/repositories/core-repository.js";
import type { RagRepository } from "@/repositories/rag-repository.js";
import type { AuditLogger } from "@/security/audit-log.js";
import type { HostResolver } from "@/security/endpoint-guard.js";
import {
  assertHostResolvesPublic,
  BYOM_ALLOWLIST_ENV,
  checkRateLimit,
  createDohResolver,
  deserializeEncryptedPayload,
  endpointKeyBinding,
  parseHostAllowlist,
  validateUserEndpoint
} from "@/security/index.js";
import type { KeyVault } from "@/security/key-vault.js";
import type { RateLimitConfig } from "@/security/rate-limiter.js";
import type { SsrSecurityError } from "@/security/ssrf-guard.js";

/**
 * Origin des gespeicherten Endpunkts als Bindung für den Schlüssel, null ohne Endpunkt.
 * Wird an die BYOK-Routen gereicht (`customKeyBinding`).
 */
export async function resolveCustomKeyBinding(
  endpointRepo: EndpointRepository,
  userId: string
): Promise<string | null> {
  const endpoint = await endpointRepo.get(userId);
  return endpoint ? endpointKeyBinding(endpoint.base_url) : null;
}

/** Eigenes Limit für den Verbindungstest je Nutzer (jeder Test löst DNS- und Endpunkt-Aufrufe aus). */
export const CUSTOM_ENDPOINT_TEST_RATE_LIMIT: RateLimitConfig = { limit: 5, windowMs: 60_000 };

/** Eigenes Limit für das Speichern je Nutzer (löst DNS-Prüfung und ggf. Schlüssel-Löschung aus, #453). */
export const CUSTOM_ENDPOINT_PUT_RATE_LIMIT: RateLimitConfig = { limit: 10, windowMs: 60_000 };

export interface ProviderEndpointRow {
  readonly user_id: string;
  readonly provider: "custom";
  readonly base_url: string;
  readonly chat_model: string;
  readonly embed_model: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

/** Zugriff auf die Tabelle provider_endpoints (Migration 0006). */
export class EndpointRepository {
  constructor(private readonly db: DatabaseAdapter) {}

  async get(userId: string): Promise<ProviderEndpointRow | null> {
    return this.db.queryOne<ProviderEndpointRow>(
      "SELECT * FROM provider_endpoints WHERE user_id = ? AND provider = 'custom'",
      [userId]
    );
  }

  private upsertStatement(row: ProviderEndpointRow): BatchStatement {
    return {
      sql: `INSERT INTO provider_endpoints (user_id, provider, base_url, chat_model, embed_model, created_at, updated_at)
       VALUES (?, 'custom', ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, provider) DO UPDATE SET
         base_url = excluded.base_url,
         chat_model = excluded.chat_model,
         embed_model = excluded.embed_model,
         updated_at = excluded.updated_at`,
      params: [
        row.user_id,
        row.base_url,
        row.chat_model,
        row.embed_model,
        row.created_at,
        row.updated_at
      ]
    };
  }

  private deleteKeyStatement(userId: string): BatchStatement {
    return {
      sql: "DELETE FROM provider_keys WHERE user_id = ? AND provider = 'custom'",
      params: [userId]
    };
  }

  /** Führt die Anweisungen atomar aus (D1.batch), sonst nacheinander (Test-Adapter ohne Batch). */
  private async runAtomic(statements: BatchStatement[]): Promise<void> {
    if (this.db.execBatch) {
      await this.db.execBatch(statements);
      return;
    }
    for (const statement of statements) {
      await this.db.run(statement.sql, statement.params);
    }
  }

  async upsert(row: ProviderEndpointRow): Promise<void> {
    const statement = this.upsertStatement(row);
    await this.db.run(statement.sql, statement.params);
  }

  /**
   * Speichert den Endpunkt und löscht bei Origin-Wechsel den gebundenen Schlüssel in einem
   * Schritt (Issue #453): kein Mischzustand aus neuem Endpunkt und altem Schlüssel.
   */
  async save(row: ProviderEndpointRow, clearKey: boolean): Promise<void> {
    const statements = clearKey
      ? [this.deleteKeyStatement(row.user_id), this.upsertStatement(row)]
      : [this.upsertStatement(row)];
    await this.runAtomic(statements);
  }

  async delete(userId: string): Promise<void> {
    await this.db.run("DELETE FROM provider_endpoints WHERE user_id = ? AND provider = 'custom'", [
      userId
    ]);
  }

  /** Löscht Endpunkt und verschlüsselten Schlüssel in einem Schritt (Issue #453). */
  async deleteWithKey(userId: string): Promise<void> {
    await this.runAtomic([
      {
        sql: "DELETE FROM provider_endpoints WHERE user_id = ? AND provider = 'custom'",
        params: [userId]
      },
      this.deleteKeyStatement(userId)
    ]);
  }
}

const ModelNameSchema = z
  .string()
  .trim()
  .min(1, "Modellname fehlt.")
  .max(200, "Modellname ist zu lang.")
  .regex(/^[\w.:/@-]+$/, "Modellname enthält unzulässige Zeichen.");

export const CustomEndpointBodySchema = z.object({
  baseUrl: z.string().trim().min(1, "Adresse fehlt.").max(500, "Adresse ist zu lang."),
  chatModel: ModelNameSchema,
  embedModel: ModelNameSchema.optional()
});

export interface CustomEndpointRoutesDependencies {
  readonly ragRepo: RagRepository;
  readonly endpointRepo: EndpointRepository;
  readonly keyVault?: KeyVault | undefined;
  /** Überschreibt die Allowlist aus `BYOM_ALLOWED_HOSTS` (Tests). */
  readonly allowlist?: readonly string[] | undefined;
  readonly resolver?: HostResolver | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  /** Überschreibt das Limit des Verbindungstests (Tests). */
  readonly testRateLimit?: RateLimitConfig | undefined;
  /** Überschreibt das Limit des Speicherns (Tests). */
  readonly putRateLimit?: RateLimitConfig | undefined;
  /** Audit-Einträge für Speichern/Löschen (Host, nie Schlüssel, Issue #453). */
  readonly auditLogger?: AuditLogger | undefined;
}

type RouteEnv = { Bindings: Env; Variables: { sessionUser?: { id: string } } };

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
} as const;
const PROBLEM_HEADERS = { "content-type": "application/problem+json; charset=utf-8" } as const;

function problem(
  c: Context<RouteEnv>,
  status: 400 | 401 | 404 | 422 | 429,
  code: string,
  detail: string,
  headers: Record<string, string> = {}
) {
  const titles = {
    400: "Bad Request",
    401: "Unauthorized",
    404: "Not Found",
    422: "Unprocessable Content",
    429: "Too Many Requests"
  } as const;
  return c.json(
    createProblemDetails({ status, title: titles[status], detail, instance: c.req.path, code }),
    status,
    { ...PROBLEM_HEADERS, ...headers }
  );
}

/** Löst die Allowlist auf: Abhängigkeit vor Umgebungsvariable. */
export function resolveAllowlist(
  deps: Pick<CustomEndpointRoutesDependencies, "allowlist">,
  env: unknown
): readonly string[] {
  if (deps.allowlist) return deps.allowlist;
  const record = (env ?? {}) as Record<string, unknown>;
  return parseHostAllowlist(record[BYOM_ALLOWLIST_ENV]);
}

/**
 * Baut einen Provider für den gespeicherten Endpunkt eines Nutzers. Liefert null, wenn kein
 * Endpunkt hinterlegt ist. Der Schlüssel ist optional (manche Endpunkte brauchen keinen).
 */
export async function loadCustomProvider(
  deps: CustomEndpointRoutesDependencies,
  userId: string,
  allowlist: readonly string[]
): Promise<OpenAiCompatibleProvider | null> {
  const endpoint = await deps.endpointRepo.get(userId);
  if (!endpoint) return null;

  let apiKey: string | undefined;
  const stored = await deps.ragRepo.getProviderKey(userId, "custom");
  if (stored && deps.keyVault) {
    // Nur für genau den Origin entschlüsselbar, für den der Schlüssel gespeichert wurde.
    apiKey = await deps.keyVault.decrypt(deserializeEncryptedPayload(stored.encrypted_key), {
      userId,
      provider: "custom",
      binding: endpointKeyBinding(endpoint.base_url)
    });
  }

  return new OpenAiCompatibleProvider({
    baseUrl: endpoint.base_url,
    apiKey,
    chatModel: endpoint.chat_model,
    embedModel: endpoint.embed_model ?? undefined,
    allowlist,
    resolver: deps.resolver,
    fetchFn: deps.fetchFn
  });
}

export function createCustomEndpointRoutes(deps: CustomEndpointRoutesDependencies): Hono<RouteEnv> {
  const router = new Hono<RouteEnv>();
  router.use("*", csrfProtection({}));

  router.get("/api/v1/providers/custom", async (c) => {
    const user = c.get("sessionUser");
    if (!user) return problem(c, 401, "UNAUTHORIZED", "Authentifizierung erforderlich.");

    const allowlist = resolveAllowlist(deps, c.env);
    const endpoint = await deps.endpointRepo.get(user.id);
    const key = await deps.ragRepo.getProviderKey(user.id, "custom");
    return c.json(
      {
        // Jeder öffentliche HTTPS-Host ist erlaubt (F247); die Allowlist schränkt nur ein.
        enabled: true,
        hostRestricted: allowlist.length > 0,
        configured: endpoint !== null,
        baseUrl: endpoint?.base_url ?? null,
        chatModel: endpoint?.chat_model ?? null,
        embedModel: endpoint?.embed_model ?? null,
        hasKey: key !== null
      },
      200,
      JSON_HEADERS
    );
  });

  router.put("/api/v1/providers/custom", async (c) => {
    const user = c.get("sessionUser");
    if (!user) return problem(c, 401, "UNAUTHORIZED", "Authentifizierung erforderlich.");

    const rule = deps.putRateLimit ?? CUSTOM_ENDPOINT_PUT_RATE_LIMIT;
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    const limit = await checkRateLimit(`rl:byom-put:usr:${user.id}`, rule, db);
    if (!limit.allowed) {
      const retryAfter = String(limit.retryAfterSeconds);
      return problem(
        c,
        429,
        "RATE_LIMIT_EXCEEDED",
        `Höchstens ${rule.limit} Speicherungen pro Minute. Bitte in ${retryAfter} Sekunden erneut versuchen.`,
        { "Retry-After": retryAfter }
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return problem(c, 400, "INVALID_JSON", "Ungültiger JSON-Body.");
    }
    const parsed = CustomEndpointBodySchema.safeParse(body);
    if (!parsed.success) {
      return problem(c, 422, "VALIDATION_ERROR", parsed.error.issues[0]?.message as string);
    }

    const allowlist = resolveAllowlist(deps, c.env);
    const check = validateUserEndpoint(parsed.data.baseUrl, allowlist);
    if (!check.valid || !check.url) {
      return problem(c, 422, check.code as string, check.reason as string);
    }
    // Früh rückmelden, wenn der Name auf interne Adressen zeigt. Geprüft wird trotzdem vor jedem
    // Aufruf erneut (DNS kann sich nach dem Speichern ändern).
    try {
      await assertHostResolvesPublic(
        check.url.hostname,
        deps.resolver ?? createDohResolver(deps.fetchFn)
      );
    } catch (err) {
      const error = err as SsrSecurityError;
      return problem(c, 422, error.code, error.message);
    }

    const now = Date.now();
    const existing = await deps.endpointRepo.get(user.id);
    const baseUrl = check.url.toString().replace(/\/+$/, "");
    // Anderer Origin (Schema, Host, Port): gespeicherten Schlüssel nie an den neuen Host
    // geben, sondern löschen. Er muss für den neuen Endpunkt neu eingegeben werden.
    const keyCleared =
      existing !== null && endpointKeyBinding(existing.base_url) !== check.url.origin;
    await deps.endpointRepo.save(
      {
        user_id: user.id,
        provider: "custom",
        base_url: baseUrl,
        chat_model: parsed.data.chatModel,
        embed_model: parsed.data.embedModel ?? null,
        created_at: existing?.created_at ?? now,
        updated_at: now
      },
      keyCleared
    );
    await deps.auditLogger?.record(c, {
      userId: user.id,
      action: "provider.custom.update",
      target: `endpoint:${check.url.hostname.replace(/^\[|\]$/g, "")}`
    });

    return c.json(
      {
        configured: true,
        baseUrl,
        chatModel: parsed.data.chatModel,
        embedModel: parsed.data.embedModel ?? null,
        keyCleared
      },
      200,
      JSON_HEADERS
    );
  });

  router.delete("/api/v1/providers/custom", async (c) => {
    const user = c.get("sessionUser");
    if (!user) return problem(c, 401, "UNAUTHORIZED", "Authentifizierung erforderlich.");

    const existing = await deps.endpointRepo.get(user.id);
    await deps.endpointRepo.deleteWithKey(user.id);
    await deps.auditLogger?.record(c, {
      userId: user.id,
      action: "provider.custom.delete",
      target: `endpoint:${existing ? new URL(existing.base_url).hostname.replace(/^\[|\]$/g, "") : "custom"}`
    });
    return c.json({ configured: false }, 200, JSON_HEADERS);
  });

  router.post("/api/v1/providers/custom/test", async (c) => {
    const user = c.get("sessionUser");
    if (!user) return problem(c, 401, "UNAUTHORIZED", "Authentifizierung erforderlich.");

    const rule = deps.testRateLimit ?? CUSTOM_ENDPOINT_TEST_RATE_LIMIT;
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    const limit = await checkRateLimit(`rl:byom-test:usr:${user.id}`, rule, db);
    if (!limit.allowed) {
      const retryAfter = String(limit.retryAfterSeconds);
      return problem(
        c,
        429,
        "RATE_LIMIT_EXCEEDED",
        `Höchstens ${rule.limit} Verbindungstests pro Minute. Bitte in ${retryAfter} Sekunden erneut versuchen.`,
        { "Retry-After": retryAfter }
      );
    }

    const allowlist = resolveAllowlist(deps, c.env);
    let provider: OpenAiCompatibleProvider | null;
    try {
      provider = await loadCustomProvider(deps, user.id, allowlist);
    } catch {
      return c.json(
        {
          ok: false,
          latencyMs: 0,
          message: "Gespeicherter Schlüssel ließ sich nicht entschlüsseln."
        },
        422,
        JSON_HEADERS
      );
    }
    if (!provider) {
      return problem(c, 404, "ENDPOINT_NOT_FOUND", "Kein eigener Endpunkt gespeichert.");
    }

    const result = await provider.probeHealth();
    return c.json(result, result.ok ? 200 : 422, JSON_HEADERS);
  });

  return router;
}

export function registerCustomEndpointRoutes(
  app: Hono<RouteEnv>,
  deps: CustomEndpointRoutesDependencies
): void {
  app.route("/", createCustomEndpointRoutes(deps));
}
