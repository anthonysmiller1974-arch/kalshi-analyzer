// Read-only Cloudflare Worker proxy for the Kalshi 15-minute BTC analyzer.
// Deployment trigger: ensure the existing Wrangler worker is published from main.
// Public market data only. No authentication secrets and no trading endpoints.
const KALSHI_API = "https://api.elections.kalshi.com/trade-api/v2";
const ALLOWED_ORIGINS = new Set([
  "https://kalshi-analyzer.pages.dev",
  "https://anthonysmiller1974-arch.github.io"
]);
const TICKER_RE = /^KXBTC15M-[A-Z0-9-]{4,80}$/;
const corsHeaders = (origin) => ({
  "Access-Control-Allow-Origin": ALLOWED_ORIGINS.has(origin) ? origin : "https://kalshi-analyzer.pages.dev",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "600",
  "Vary": "Origin",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff"
});
function reply(body, status, headers) {
  return new Response(body, { status, headers });
}
function json(data, status, headers) {
  return reply(JSON.stringify(data), status, {
    ...headers,
    "Content-Type": "application/json; charset=utf-8"
  });
}
function validTicker(value) {
  return typeof value === "string" && TICKER_RE.test(value.toUpperCase());
}
function allowedRoute(path, params) {
  if (path === "/health") return { path, health: true };
  if (path === "/markets") {
    if (params.get("series_ticker") !== "KXBTC15M") return null;
    return { path };
  }
  if (path === "/markets/candlesticks") {
    const tickers = (params.get("market_tickers") || "").split(",").filter(Boolean);
    if (!tickers.length || tickers.length > 20 || !tickers.every(validTicker)) return null;
    return { path };
  }
  let match = path.match(/^\/markets\/([^/]+)$/);
  if (match && validTicker(decodeURIComponent(match[1]))) return { path };
  match = path.match(/^\/markets\/([^/]+)\/orderbook$/);
  if (match && validTicker(decodeURIComponent(match[1]))) return { path };
  match = path.match(/^\/historical\/markets\/([^/]+)\/candlesticks$/);
  if (match && validTicker(decodeURIComponent(match[1]))) return { path };
  return null;
}
export default {
  async fetch(request) {
    const origin = request.headers.get("Origin") || "";
    const headers = corsHeaders(origin);
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return json({ error: "Origin not allowed" }, 403, headers);
    }
    if (request.method === "OPTIONS") {
      return reply(null, 204, headers);
    }
    if (request.method !== "GET") {
      return json({ error: "GET only; this proxy cannot place trades" }, 405, headers);
    }
    const incoming = new URL(request.url);
    const route = allowedRoute(incoming.pathname, incoming.searchParams);
    if (!route) return json({ error: "Route or market not allowed" }, 400, headers);
    if (route.health) {
      return json({ ok: true, service: "kalshi-btc15m-read-only-proxy" }, 200, headers);
    }
    const upstreamUrl = new URL(KALSHI_API + incoming.pathname);
    for (const [key, value] of incoming.searchParams) {
      upstreamUrl.searchParams.append(key, value);
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const upstream = await fetch(upstreamUrl.toString(), {
        method: "GET",
        headers: { "Accept": "application/json" },
        signal: controller.signal,
        cf: { cacheTtl: 0, cacheEverything: false }
      });
      const body = await upstream.text();
      return reply(body, upstream.status, {
        ...headers,
        "Content-Type": upstream.headers.get("Content-Type") || "application/json; charset=utf-8"
      });
    } catch (error) {
      return json({
        error: "Kalshi upstream request failed",
        detail: error && error.name === "AbortError" ? "Upstream timeout" : "Upstream unavailable"
      }, 502, headers);
    } finally {
      clearTimeout(timeout);
    }
  }
};
