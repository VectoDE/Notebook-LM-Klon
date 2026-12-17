/**
 * Schutz für nutzereigene KI-Endpunkte (BYOM, Issue #247).
 *
 * Nutzer können einen OpenAI-kompatiblen Endpunkt (z. B. RelationFlow) hinterlegen. Der Worker
 * ruft diese Adresse serverseitig auf, deshalb gelten strengere Regeln als beim URL-Import:
 *
 * 1. Nur `https:`, keine Zugangsdaten in der URL, kein Query-String, kein Fragment, nur Port 443.
 * 2. Jeder öffentliche Host ist erlaubt (Entscheidung F247). `BYOM_ALLOWED_HOSTS` (kommagetrennt,
 *    `*.example.com` erlaubt Subdomains) schränkt optional zusätzlich ein; leer = keine Einschränkung.
 * 3. Gesperrt sind private, lokale, reservierte und Metadaten-Adressen in jeder Schreibweise sowie
 *    interne Namen: `localhost`, `*.localhost`, `*.local`, `*.localdomain`, `*.internal`, `*.arpa`
 *    (inkl. `*.home.arpa`) und Namen ohne Punkt.
 * 4. DNS-Prüfung vor jedem Aufruf: alle A/AAAA-Einträge müssen öffentlich sein (gegen
 *    DNS-Rebinding auf interne Adressen). Schlägt die Auflösung fehl, wird blockiert.
 * 5. Weiterleitungen werden nie verfolgt (`redirect: "manual"`, jede 3xx-Antwort = Fehler).
 * 6. Zeitlimit bis zu den Antwort-Headern; Größen- und Leerlauflimits setzt der Adapter.
 *
 * Restrisiko auf Cloudflare Workers: `fetch` löst den Namen danach selbst noch einmal auf, die
 * Verbindung lässt sich dort nicht an die geprüfte IP binden. Zwischen Prüfung und Verbindungsaufbau
 * kann sich die Auflösung deshalb ändern (TOCTOU, Rebinding mit kurzer TTL). Ausgehende Anfragen laufen
 * dort über das Cloudflare-Netz, private Netze des Betreibers sind nicht erreichbar. Im Node-Betrieb
 * übergibt `node-server.ts` ein `fetch` aus `node/pinned-fetch.ts`, das jede beim Verbindungsaufbau
 * aufgelöste Adresse prüft; dort gibt es diese Lücke nicht.
 */

import {
  assertHostResolvesPublic,
  type HostResolver,
  isPrivateOrLocalHost,
  parseIpv4ToUint32,
  parseIpv6,
  SsrSecurityError
} from "./ssrf-guard.js";

export {
  assertHostResolvesPublic,
  createDohResolver,
  type HostResolver,
  isBlockedIp
} from "./ssrf-guard.js";

export const BYOM_ALLOWLIST_ENV = "BYOM_ALLOWED_HOSTS";
export const DEFAULT_ENDPOINT_TIMEOUT_MS = 30_000;

export interface EndpointValidation {
  readonly valid: boolean;
  readonly url?: URL;
  readonly reason?: string;
  readonly code?: string;
}

/** Liest die Allowlist aus einem kommagetrennten Wert (Groß-/Kleinschreibung egal). */
export function parseHostAllowlist(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

/** Prüft einen Host gegen die Allowlist. `*.example.com` passt nur auf echte Subdomains. */
export function isHostAllowed(host: string, allowlist: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.+$/, "");
  return allowlist.some((entry) => {
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(1);
      return h.endsWith(suffix) && h.length > suffix.length;
    }
    return h === entry;
  });
}

/** Endungen interner Namensräume (RFC 6761, RFC 6762, RFC 8375, ICANN `.internal`). */
const INTERNAL_SUFFIXES = [".localhost", ".local", ".localdomain", ".internal", ".arpa"] as const;

/**
 * true, wenn ein Host (Name oder IP-Literal) kein öffentliches Ziel ist. Strenger als der
 * URL-Import: zusätzlich gesperrt sind Namen ohne Punkt (Intranet-Namen, Suchdomänen) und `*.arpa`.
 */
export function isBlockedEndpointHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.+$/, "");
  if (parseIpv4ToUint32(h) !== null || parseIpv6(h) !== null) return isPrivateOrLocalHost(h);
  if (!h.includes(".")) return true;
  if (INTERNAL_SUFFIXES.some((suffix) => h.endsWith(suffix))) return true;
  return isPrivateOrLocalHost(h);
}

/**
 * Statische Prüfung einer Endpunkt-Basis-URL (ohne Netzwerkzugriff). Eine leere Allowlist
 * bedeutet: alle öffentlichen Hosts sind erlaubt.
 */
export function validateUserEndpoint(
  rawUrl: string,
  allowlist: readonly string[]
): EndpointValidation {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, code: "ENDPOINT_INVALID", reason: "Ungültiges URL-Format." };
  }

  if (parsed.protocol !== "https:") {
    return { valid: false, code: "ENDPOINT_NOT_HTTPS", reason: "Nur HTTPS-Adressen sind erlaubt." };
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      code: "ENDPOINT_CREDENTIALS",
      reason: "Zugangsdaten in der URL sind nicht erlaubt."
    };
  }
  if (parsed.search || parsed.hash) {
    return {
      valid: false,
      code: "ENDPOINT_INVALID",
      reason: "Query-Parameter und Fragmente sind nicht erlaubt."
    };
  }
  // URL normalisiert ":443" bei https zu "", jeder gesetzte Port ist also ein anderer.
  if (parsed.port) {
    return {
      valid: false,
      code: "ENDPOINT_PORT",
      reason: "Nur der HTTPS-Standardport 443 ist erlaubt."
    };
  }
  if (isBlockedEndpointHost(parsed.hostname)) {
    return {
      valid: false,
      code: "SSRF_DETECTED",
      reason: "Private, lokale, interne und reservierte Adressen sind gesperrt (SSRF-Schutz)."
    };
  }
  if (allowlist.length > 0 && !isHostAllowed(parsed.hostname, allowlist)) {
    return {
      valid: false,
      code: "ENDPOINT_NOT_ALLOWED",
      reason: `Host '${parsed.hostname}' steht nicht auf der Allowlist.`
    };
  }
  return { valid: true, url: parsed };
}

export interface GuardedFetchOptions {
  readonly allowlist: readonly string[];
  readonly resolver: HostResolver;
  readonly fetchFn: typeof fetch;
  readonly timeoutMs?: number | undefined;
}

/**
 * Ruft eine Adresse unterhalb eines geprüften Endpunkts auf. Jede Prüfung läuft bei jedem Aufruf
 * erneut, Weiterleitungen werden abgelehnt.
 */
export async function guardedEndpointFetch(
  url: string,
  init: RequestInit,
  options: GuardedFetchOptions
): Promise<Response> {
  const validation = validateUserEndpoint(url, options.allowlist);
  if (!validation.valid || !validation.url) {
    throw new SsrSecurityError(validation.reason as string, validation.code);
  }
  await assertHostResolvesPublic(validation.url.hostname, options.resolver);

  // Zeitlimit nur bis die Antwort-Header da sind; das Lesen des Bodys (Streams) begrenzt der
  // Aufrufer über sein eigenes Signal bzw. ein Leerlauf-Limit je Chunk.
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("Zeitüberschreitung beim Endpunkt.", "TimeoutError")),
    options.timeoutMs ?? DEFAULT_ENDPOINT_TIMEOUT_MS
  );
  const signal = init.signal
    ? AbortSignal.any([init.signal, controller.signal])
    : controller.signal;
  let response: Response;
  try {
    response = await options.fetchFn(validation.url.toString(), {
      ...init,
      redirect: "manual",
      signal
    });
  } finally {
    clearTimeout(timer);
  }

  if (response.status >= 300 && response.status < 400) {
    throw new SsrSecurityError(
      "Weiterleitungen sind für eigene Endpunkte gesperrt.",
      "REDIRECT_BLOCKED"
    );
  }
  return response;
}

/** Höchstgröße einer Antwort vom Nutzer-Endpunkt (JSON, Embeddings, Stream gesamt). */
export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Fehlerantworten werden nur bis zu dieser Größe gelesen, der Rest wird verworfen. */
export const MAX_ERROR_BODY_BYTES = 4096;

/** Fehler, wenn eine Antwort das Größenlimit überschreitet. */
export class ResponseTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`Antwort des Endpunkts ist zu groß (Limit ${limit} Bytes).`);
    this.name = "ResponseTooLargeError";
  }
}

/**
 * Liest einen Antwort-Body höchstens bis `maxBytes`. Mit `truncate` wird danach abgeschnitten
 * (für Fehlertexte), sonst wirft die Funktion `ResponseTooLargeError`. Eine zu große
 * Content-Length wird abgelehnt, ohne den Body zu lesen. Die Verbindung wird in beiden Fällen
 * geschlossen.
 *
 * Mit `signal` gilt eine Frist auch für das Lesen: bricht das Signal ab (Gesamtfrist oder
 * Abbruch durch den Aufrufer), wird der Reader geschlossen und der Abbruchgrund geworfen. So
 * kann ein langsamer Endpunkt den Worker nicht über das Body-Lesen festhalten.
 */
export async function readBodyLimited(
  res: Response,
  maxBytes: number,
  mode: "throw" | "truncate" = "throw",
  signal?: AbortSignal
): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (mode === "throw" && declared > maxBytes) {
    await Promise.allSettled([res.body?.cancel()]);
    throw new ResponseTooLargeError(maxBytes);
  }
  if (!res.body) return "";

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let text = "";
  let total = 0;
  while (true) {
    const { done, value } = await readUntilAborted(reader, signal);
    if (done) break;
    const remaining = maxBytes - total;
    total += value.byteLength;
    if (value.byteLength > remaining) {
      await Promise.allSettled([reader.cancel()]);
      if (mode === "throw") throw new ResponseTooLargeError(maxBytes);
      text += decoder.decode(value.subarray(0, remaining));
      return text;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** Grund eines abgebrochenen Signals als Error (AbortSignal.reason kann beliebig sein). */
export function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new DOMException("Zeitüberschreitung beim Endpunkt.", "TimeoutError");
}

/**
 * Liest den nächsten Teil; bricht `signal` vorher oder währenddessen ab, wird der Reader
 * geschlossen und der Abbruchgrund geworfen.
 */
export async function readUntilAborted(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) return reader.read();
  if (signal.aborted) {
    const error = abortReason(signal);
    await Promise.allSettled([reader.cancel(error)]);
    throw error;
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      const error = abortReason(signal);
      reject(error);
      void Promise.allSettled([reader.cancel(error)]);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([reader.read(), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort as () => void);
  }
}

/**
 * Frist als Signal mit eigenem Timer (räumbar, damit kein Timer offen bleibt). Ein optionales
 * Signal des Aufrufers wird mit eingebunden.
 */
export function deadlineSignal(
  ms: number,
  outer?: AbortSignal
): { readonly signal: AbortSignal; clear(): void } {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("Zeitüberschreitung beim Endpunkt.", "TimeoutError")),
    ms
  );
  return {
    signal: outer ? AbortSignal.any([outer, controller.signal]) : controller.signal,
    clear: () => clearTimeout(timer)
  };
}

/**
 * Bindung eines gespeicherten Endpunkt-Schlüssels: Origin (Schema, Host, Port) der Adresse.
 * Der Wert geht als Associated Data in die Verschlüsselung ein; ein Schlüssel lässt sich nur
 * für genau diesen Origin entschlüsseln und damit nie an einen anderen Host senden.
 */
export function endpointKeyBinding(baseUrl: string): string {
  return new URL(baseUrl).origin;
}

/**
 * Entfernt einen Schlüssel aus Fehlertexten und kürzt sie. Manche Anbieter wiederholen den
 * gesendeten Schlüssel in Fehlermeldungen; der darf nie in Logs oder Antworten landen.
 */
export function redactSecret(text: string, secret: string | undefined, maxLength = 200): string {
  let out = text;
  if (secret && secret.length >= 4) {
    out = out.split(secret).join("[redacted]");
    // URL-kodierte Form desselben Schlüssels (z. B. in einer wiederholten Anfrage-URL).
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join("[redacted]");
  }
  // Typische Schlüsselformen zusätzlich entfernen (sk-…, Bearer …, Issue #453)
  out = out.replace(/\b(sk|gsk|rf)[-_][A-Za-z0-9_-]{8,}/g, "[redacted]");
  out = out.replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  // Kopfzeilen mit Schlüssel: x-api-key: …, api-key=…, apikey: …
  out = out.replace(
    /\b(x-api-key|api-key|apikey)["']?(\s*[:=]\s*)["']?[^\s",;]+/gi,
    "$1$2[redacted]"
  );
  // Schlüssel in Query-Parametern: ?key=…, &api_key=…, &access_token=…
  out = out.replace(/([?&](?:key|api_key|access_token)=)[^&\s"']+/gi, "$1[redacted]");
  // JWTs (drei Base64url-Teile, Kopf beginnt mit eyJ)
  out = out.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]");
  // Lange Base64-Blöcke (kodierte Schlüssel/Tokens); normale Fehlertexte bleiben lesbar.
  out = out.replace(
    /(?=[A-Za-z0-9+/]*\d)(?=[A-Za-z0-9+/]*[A-Za-z])[A-Za-z0-9+/]{40,}={0,2}/g,
    "[redacted]"
  );
  return out.length > maxLength ? `${out.slice(0, maxLength)}…` : out;
}
