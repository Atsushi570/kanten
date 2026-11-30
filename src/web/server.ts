import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import type { Initiative } from "../config.ts";
import { readLimitSamples } from "../limits.ts";
import { addDays, localDateHour } from "../time.ts";
import { buildModel, firstDateNeeded, type KpiOptions, loadDaily, parseRange, parseView } from "./model.ts";
import { renderPage } from "./page.ts";

export interface ServeOptions {
  dataDir: string;
  timezone: string;
  initiatives: Initiative[];
  kpi: KpiOptions;
  /** Show the cost estimate. Off when `pricing.enabled` is false. */
  cost: boolean;
  /** For tests. Defaults to the clock. */
  now?: () => number;
  home?: string;
}

/**
 * Everything the page needs is inline, so the policy allows no script and no request to any other origin.
 * The page has no forms posting anywhere either.
 */
const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

/** The daily files are read again on every request, so the page shows what the last `collect` wrote. */
export function createWebServer(opts: ServeOptions): Server {
  const now = opts.now ?? Date.now;
  const home = opts.home ?? homedir();
  return createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      // A request line such as `GET http://[ HTTP/1.1` must not take the whole server down.
      res.writeHead(400, { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" });
      res.end("bad request\n");
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { ...SECURITY_HEADERS, allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" });
      res.end("method not allowed\n");
      return;
    }
    if (url.pathname === "/healthz") {
      res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : "ok\n");
      return;
    }
    if (url.pathname !== "/") {
      res.writeHead(404, { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" });
      res.end("not found\n");
      return;
    }
    let html: string;
    try {
      const at = now();
      const today = localDateHour(at, opts.timezone).date;
      const range = parseRange(url.searchParams.get("days"));
      const first = firstDateNeeded(today, range);
      const load = loadDaily(opts.dataDir, first);
      const model = buildModel({
        load,
        today,
        range,
        initiatives: opts.initiatives,
        kpi: opts.kpi,
        // The readings are kept per UTC day, which may start a day before the local one.
        limits: readLimitSamples(opts.dataDir, first === null ? null : addDays(first, -1)),
        timezone: opts.timezone,
        now: new Date(at).toISOString(),
        cost: opts.cost,
      });
      html = renderPage(model, { home, view: parseView(url.searchParams.get("view")) });
    } catch (err) {
      res.writeHead(500, { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" });
      res.end(`kanten: ${(err as Error).message}\n`);
      return;
    }
    res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" });
    res.end(req.method === "HEAD" ? undefined : html);
  });
}
