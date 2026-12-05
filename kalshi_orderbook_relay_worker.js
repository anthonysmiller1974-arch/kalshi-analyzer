// Read-only Cloudflare Worker proxy for the Kalshi 15-minute BTC analyzer.
// Public market data routes remain unchanged. The temporary BRTI test route is
// read-only, fixed to one historical hour, and never exposes signing material.
const KALSHI_API = "https://api.elections.kalshi.com/trade-api/v2";
const CF_BENCHMARK_API = "https://external-api.kalshi.com";
const BRTI_TEST_TIMESTAMP = "2018-12-01T00:00:00.000Z";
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
  if (path === "/cfbenchmarks-test" && [...params.keys()].length === 0) {
    return { path, brtiTest: true };
  }
  if (path === "/cfbenchmarks-current-test" && [...params.keys()].length === 0) {
    return { path, brtiCurrentTest: true };
  }
  if (path === "/brti/hour") {
    if ([...params.keys()].some(key => key !== "timestamp")) return null;
    const timestamp = params.get("timestamp") || "";
    const ms = Date.parse(timestamp);
    if (!Number.isFinite(ms) || ms % 3600000 !== 0 || ms > Date.now() + 3600000 || ms < Date.parse("2018-01-01T00:00:00Z")) return null;
    return { path, brtiHour: true, hour: new Date(ms).toISOString() };
  }
  if (path === "/brti/current" && [...params.keys()].length === 0) {
    return { path, brtiCurrent: true };
  }
  if (path === "/cfbenchmarks-settlement-test" && [...params.keys()].length === 0) {
    return { path, brtiSettlementTest: true };
  }
  if (path === "/cfbenchmarks-settlement-batch-test" && [...params.keys()].length === 0) {
    return { path, brtiSettlementBatchTest: true };
  }
  // Public, read-only Kalshi archive boundary; no query parameters accepted.
  if (path === "/historical/cutoff" && [...params.keys()].length === 0) {
    return { path, historicalCutoff: true };
  }
  if (path === "/ws/kalshi") {
    if ([...params.keys()].some(key => key !== "ticker")) return null;
    const ticker = params.get("ticker") || "";
    if (!validTicker(ticker)) return null;
    return { path, kalshiWs: true, ticker: ticker.toUpperCase() };
  }
  if (path === "/markets") {
    if (params.get("series_ticker") !== "KXBTC15M") return null;
    return { path };
  }
  if (path === "/markets/trades") {
    const allowedParams = new Set(["ticker", "limit", "cursor"]);
    if ([...params.keys()].some(key => !allowedParams.has(key))) return null;
    const ticker = params.get("ticker") || "";
    if (!validTicker(ticker)) return null;
    const limit = params.get("limit");
    if (limit !== null && (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 1000)) return null;
    const cursor = params.get("cursor");
    if (cursor !== null && cursor.length > 2048) return null;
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
  if (path === "/historical/markets") {
    const allowedParams = new Set(["series_ticker", "limit", "cursor", "mve_filter"]);
    if ([...params.keys()].some(key => !allowedParams.has(key))) return null;
    if (params.get("series_ticker") !== "KXBTC15M") return null;
    const limit = params.get("limit");
    if (limit !== null && (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 1000)) return null;
    const cursor = params.get("cursor");
    if (cursor !== null && cursor.length > 2048) return null;
    const mveFilter = params.get("mve_filter");
    if (mveFilter !== null && !["exclude", "only"].includes(mveFilter)) return null;
    return { path };
  }
  match = path.match(/^\/historical\/markets\/([^/]+)$/);
  if (match && validTicker(decodeURIComponent(match[1])) && [...params.keys()].length === 0) return { path };
  match = path.match(/^\/historical\/markets\/([^/]+)\/candlesticks$/);
  if (match && validTicker(decodeURIComponent(match[1]))) return { path };
  return null;
}
function pemToArrayBuffer(pem) {
  const base64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}
async function signKalshiRequest(env, timestamp, path) {
  if (!env.KALSHI_API_KEY_ID || !env.KALSHI_PRIVATE_KEY) {
    throw new Error("Missing KALSHI_API_KEY_ID or KALSHI_PRIVATE_KEY Worker secret");
  }
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(env.KALSHI_PRIVATE_KEY),
    { name: "Ed25519" },
    false,
    ["sign"]
  );
  const message = new TextEncoder().encode(timestamp + "GET" + path);
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, key, message);
  let binary = "";
  for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte);
  return {
    "KALSHI-ACCESS-KEY": env.KALSHI_API_KEY_ID,
    "KALSHI-ACCESS-TIMESTAMP": timestamp,
    "KALSHI-ACCESS-SIGNATURE": btoa(binary),
    "Accept": "application/json"
  };
}
function findLargestArray(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 8) return null;
  let best = null;
  if (Array.isArray(value)) best = value;
  for (const child of Object.values(value)) {
    const found = findLargestArray(child, depth + 1);
    if (found && (!best || found.length > best.length)) best = found;
  }
  return best;
}
async function runBrtiHistoryTest(env, headers) {
  const path = "/trade-api/v2/cfbenchmarks/history/values";
  const timestamp = String(Date.now());
  try {
    const authHeaders = await signKalshiRequest(env, timestamp, path);
    const url = new URL(CF_BENCHMARK_API + path);
    url.searchParams.set("id", "BRTI");
    url.searchParams.set("timespan", "HOUR");
    url.searchParams.set("timestamp", BRTI_TEST_TIMESTAMP);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let upstream;
    try {
      upstream = await fetch(url.toString(), {
        method: "GET",
        headers: authHeaders,
        signal: controller.signal,
        cf: { cacheTtl: 0, cacheEverything: false }
      });
    } finally {
      clearTimeout(timeout);
    }
    const raw = await upstream.text();
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return json({
        ok: false,
        stage: "upstream-response",
        upstream_status: upstream.status,
        response_preview: raw.slice(0, 1200)
      }, upstream.ok ? 502 : upstream.status, headers);
    }
    if (!upstream.ok) {
      return json({
        ok: false,
        stage: "kalshi-api",
        upstream_status: upstream.status,
        response: parsed
      }, upstream.status, headers);
    }
    const samples = findLargestArray(parsed);
    return json({
      ok: true,
      test: "authenticated CF Benchmarks historical BRTI",
      benchmark: "BRTI",
      requested_hour_utc: BRTI_TEST_TIMESTAMP,
      upstream_status: upstream.status,
      top_level_fields: Object.keys(parsed || {}),
      records_found: samples ? samples.length : null,
      first_records: samples ? samples.slice(0, 3) : null,
      last_records: samples && samples.length > 3 ? samples.slice(-3) : null,
      note: "Read-only diagnostic. No Kalshi contract quotes or Coinbase data are used."
    }, 200, headers);
  } catch (error) {
    const message = error && typeof error.message === "string" ? error.message : "Unknown signing or network error";
    return json({
      ok: false,
      stage: "worker-signing-or-fetch",
      error: message.slice(0, 240)
    }, 500, headers);
  }
}

async function runBrtiSettlementTest(env, headers) {
  // Fixed, read-only reconstruction test for one finalized Kalshi market.
  const path = "/trade-api/v2/cfbenchmarks/history/values";
  const timestamp = String(Date.now());
  const market = {
    ticker: "KXBTC15M-26SEP301945-45",
    open_time: "2026-09-30T23:30:00Z",
    close_time: "2026-09-30T23:45:00Z",
    official_result: "no"
  };
  try {
    const authHeaders = await signKalshiRequest(env, timestamp, path);
    const url = new URL(CF_BENCHMARK_API + path);
    url.searchParams.set("id", "BRTI");
    url.searchParams.set("timespan", "HOUR");
    url.searchParams.set("timestamp", "2026-09-30T23:00:00.000Z");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let upstream;
    try {
      upstream = await fetch(url.toString(), {
        method: "GET", headers: authHeaders, signal: controller.signal,
        cf: { cacheTtl: 0, cacheEverything: false }
      });
    } finally {
      clearTimeout(timeout);
    }
    const raw = await upstream.text();
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch {
      return json({ ok: false, stage: "upstream-response", upstream_status: upstream.status, response_preview: raw.slice(0, 1000) }, 502, headers);
    }
    if (!upstream.ok) return json({ ok: false, stage: "kalshi-api", upstream_status: upstream.status, response: parsed }, upstream.status, headers);
    const records = findLargestArray(parsed) || [];
    const averageWindow = (startIso, endIso) => {
      const start = Date.parse(startIso);
      const end = Date.parse(endIso);
      const selected = records.filter(record => {
        const t = Number(record && record.time);
        const v = Number(record && record.value);
        return Number.isFinite(t) && Number.isFinite(v) && t >= start && t < end;
      });
      return {
        start_utc: startIso, end_utc: endIso, sample_count: selected.length,
        average: selected.length ? selected.reduce((sum, record) => sum + Number(record.value), 0) / selected.length : null
      };
    };
    const opening = averageWindow("2026-09-30T23:29:00.000Z", market.open_time);
    const closing = averageWindow("2026-09-30T23:44:00.000Z", market.close_time);
    // CF Benchmarks documents PER_SECOND values at exact second boundaries.
    // Compare those 60 readings with the full 300-reading (PER_200MS) average.
    const averageSecondBoundaries = (startIso, endIso) => {
      const start = Date.parse(startIso);
      const end = Date.parse(endIso);
      const selected = records.filter(record => {
        const t = Number(record && record.time);
        const v = Number(record && record.value);
        return Number.isFinite(t) && Number.isFinite(v) &&
          t >= start && t < end && t % 1000 === 0;
      });
      const average = selected.length
        ? selected.reduce((sum, record) => sum + Number(record.value), 0) / selected.length
        : null;
      return {
        start_utc: startIso, end_utc: endIso, sample_count: selected.length,
        first_readings: selected.slice(0, 3),
        last_readings: selected.slice(-3),
        average,
        average_rounded_2dp: average === null ? null : Number(average.toFixed(2))
      };
    };
    const opening60 = averageSecondBoundaries("2026-09-30T23:29:00.000Z", market.open_time);
    const closing60 = averageSecondBoundaries("2026-09-30T23:44:00.000Z", market.close_time);
    const calculated300 = opening.average !== null && closing.average !== null
      ? (closing.average >= opening.average ? "yes" : "no") : null;
    const calculated60 = opening60.sample_count === 60 && closing60.sample_count === 60
      ? (closing60.average_rounded_2dp >= opening60.average_rounded_2dp ? "yes" : "no") : null;
    return json({
      ok: true, test: "fixed Kalshi settlement reconstruction using BRTI only",
      benchmark: "BRTI", market, upstream_status: upstream.status,
      records_in_hour: records.length,
      all_200ms_readings: { opening, closing, reconstructed_result: calculated300 },
      one_per_second_boundary_readings: {
        opening: opening60, closing: closing60,
        reconstructed_result: calculated60,
        matches_official_result: calculated60 !== null && calculated60 === market.official_result
      },
      matches_official_result_using_all_300: calculated300 !== null && calculated300 === market.official_result,
      note: "Diagnostic compares all 200ms BRTI readings with the 60 exact-second-boundary readings documented by CF Benchmarks as PER_SECOND. The settlement selection is not treated as proven by one market."
    }, 200, headers);
  } catch (error) {
    const message = error && typeof error.message === "string" ? error.message : "Unknown signing or network error";
    return json({ ok: false, stage: "worker-signing-or-fetch", error: message.slice(0, 240) }, 500, headers);
  }
}

async function runBrtiSettlementBatchTest(env, headers) {
  // Five fixed, finalized markets spanning YES and NO results on 2026-09-30.
  // This is a read-only diagnostic; it does not touch analyzer predictions.
  const markets = [
    { ticker: "KXBTC15M-26SEP301945-45", open_time: "2026-09-30T23:30:00Z", close_time: "2026-09-30T23:45:00Z", official_result: "no" },
    { ticker: "KXBTC15M-26SEP301930-30", open_time: "2026-09-30T23:15:00Z", close_time: "2026-09-30T23:30:00Z", official_result: "no" },
    { ticker: "KXBTC15M-26SEP301915-15", open_time: "2026-09-30T23:00:00Z", close_time: "2026-09-30T23:15:00Z", official_result: "yes" },
    { ticker: "KXBTC15M-26SEP301900-00", open_time: "2026-09-30T22:45:00Z", close_time: "2026-09-30T23:00:00Z", official_result: "no" },
    { ticker: "KXBTC15M-26SEP301845-45", open_time: "2026-09-30T22:30:00Z", close_time: "2026-09-30T22:45:00Z", official_result: "no" }
  ];
  const path = "/trade-api/v2/cfbenchmarks/history/values";
  const hours = ["2026-09-30T22:00:00.000Z", "2026-09-30T23:00:00.000Z"];
  try {
    const recordsByHour = new Map();
    for (const hour of hours) {
      const authHeaders = await signKalshiRequest(env, String(Date.now()), path);
      const url = new URL(CF_BENCHMARK_API + path);
      url.searchParams.set("id", "BRTI");
      url.searchParams.set("timespan", "HOUR");
      url.searchParams.set("timestamp", hour);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      let upstream;
      try {
        upstream = await fetch(url.toString(), {
          method: "GET", headers: authHeaders, signal: controller.signal,
          cf: { cacheTtl: 0, cacheEverything: false }
        });
      } finally {
        clearTimeout(timeout);
      }
      const raw = await upstream.text();
      let parsed;
      try { parsed = JSON.parse(raw); }
      catch {
        return json({ ok: false, stage: "upstream-response", requested_hour_utc: hour, upstream_status: upstream.status, response_preview: raw.slice(0, 1000) }, 502, headers);
      }
      if (!upstream.ok) return json({ ok: false, stage: "kalshi-api", requested_hour_utc: hour, upstream_status: upstream.status, response: parsed }, upstream.status, headers);
      recordsByHour.set(hour.slice(0, 13), findLargestArray(parsed) || []);
    }
    const allRecords = [...recordsByHour.values()].flat();
    const averageWindow = (startIso, endIso, secondOnly) => {
      const start = Date.parse(startIso), end = Date.parse(endIso);
      const selected = allRecords.filter(record => {
        const t = Number(record && record.time), v = Number(record && record.value);
        return Number.isFinite(t) && Number.isFinite(v) && t >= start && t < end && (!secondOnly || t % 1000 === 0);
      });
      const average = selected.length ? selected.reduce((sum, record) => sum + Number(record.value), 0) / selected.length : null;
      return { start_utc: startIso, end_utc: endIso, sample_count: selected.length, average, average_rounded_2dp: average === null ? null : Number(average.toFixed(2)) };
    };
    const results = markets.map(market => {
      const openStart = new Date(Date.parse(market.open_time) - 60000).toISOString();
      const closeStart = new Date(Date.parse(market.close_time) - 60000).toISOString();
      const opening60 = averageWindow(openStart, market.open_time, true);
      const closing60 = averageWindow(closeStart, market.close_time, true);
      const opening200 = averageWindow(openStart, market.open_time, false);
      const closing200 = averageWindow(closeStart, market.close_time, false);
      const result60 = opening60.sample_count === 60 && closing60.sample_count === 60
        ? (closing60.average_rounded_2dp >= opening60.average_rounded_2dp ? "yes" : "no") : null;
      const result200 = opening200.sample_count === 300 && closing200.sample_count === 300
        ? (closing200.average >= opening200.average ? "yes" : "no") : null;
      return {
        ticker: market.ticker, open_time: market.open_time, close_time: market.close_time,
        official_result: market.official_result,
        opening_60_second_average: opening60, closing_60_second_average: closing60,
        opening_all_200ms_average: opening200, closing_all_200ms_average: closing200,
        reconstructed_result_60: result60, reconstructed_result_all_200ms: result200,
        matches_official_60: result60 !== null && result60 === market.official_result,
        matches_official_200ms: result200 !== null && result200 === market.official_result,
        price_change_60_second_average: opening60.average_rounded_2dp !== null && closing60.average_rounded_2dp !== null
          ? Number((closing60.average_rounded_2dp - opening60.average_rounded_2dp).toFixed(2)) : null
      };
    });
    const complete = results.filter(r => r.reconstructed_result_60 !== null);
    return json({
      ok: true, test: "five-market BRTI settlement reconstruction",
      benchmark: "BRTI", markets_tested: results.length,
      complete_60_sample_markets: complete.length,
      matches_official_60: complete.filter(r => r.matches_official_60).length,
      matches_official_all_200ms: results.filter(r => r.reconstructed_result_all_200ms !== null && r.matches_official_200ms).length,
      yes_markets: results.filter(r => r.official_result === "yes").length,
      no_markets: results.filter(r => r.official_result === "no").length,
      hourly_record_counts: Object.fromEntries([...recordsByHour.entries()].map(([hour, records]) => [hour, records.length])),
      results,
      note: "Outcome agreement tests are not proof of exact published settlement-price replication. Compare source sampling and rounding rules separately."
    }, 200, headers);
  } catch (error) {
    const message = error && typeof error.message === "string" ? error.message : "Unknown signing or network error";
    return json({ ok: false, stage: "worker-signing-or-fetch", error: message.slice(0, 240) }, 500, headers);
  }
}

async function runBrtiHour(env, headers, hour) {
  if (!env.BRTI_HISTORY) {
    return json({ ok: false, stage: "storage", error: "BRTI_HISTORY KV binding is not configured" }, 503, headers);
  }
  const key = "brti:v1:" + hour;
  try {
    const cached = await env.BRTI_HISTORY.get(key, "json");
    if (cached && Array.isArray(cached.records) && cached.records.length &&
        Number(cached.records[0].sample_count) === 60 && Number(cached.records[0].sample_count_200ms) >= 250) {
      return json({ ok: true, benchmark: "BRTI", hour_utc: hour, source_records_found: cached.source_records_found,
        records_found: cached.records.length, fetched_at: cached.fetched_at, cached: true, records: cached.records }, 200, headers);
    }
  } catch (error) {
    return json({ ok: false, stage: "storage-read", error: String(error.message || error).slice(0, 200) }, 503, headers);
  }
  const path = "/trade-api/v2/cfbenchmarks/history/values";
  try {
    const authHeaders = await signKalshiRequest(env, String(Date.now()), path);
    const url = new URL(CF_BENCHMARK_API + path);
    url.searchParams.set("id", "BRTI");
    url.searchParams.set("timespan", "HOUR");
    url.searchParams.set("timestamp", hour);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    let upstream;
    try {
      upstream = await fetch(url.toString(), { method: "GET", headers: authHeaders, signal: controller.signal,
        cf: { cacheTtl: 0, cacheEverything: false } });
    } finally { clearTimeout(timeout); }
    const raw = await upstream.text();
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { return json({ ok: false, stage: "upstream-response", upstream_status: upstream.status,
      response_preview: raw.slice(0, 1000) }, upstream.ok ? 502 : upstream.status, headers); }
    if (!upstream.ok) return json({ ok: false, stage: "cfbenchmarks-api", upstream_status: upstream.status,
      response: parsed }, upstream.status, headers);
    const source = findLargestArray(parsed) || [];
    const records = source.map(record => ({ time: Number(record && record.time), value: Number(record && record.value) }))
      .filter(record => Number.isFinite(record.time) && Number.isFinite(record.value))
      .sort((a, b) => a.time - b.time);
    if (!records.length) return json({ ok: false, stage: "data-validation", error: "No usable BRTI time/value records returned",
      top_level_fields: Object.keys(parsed || {}) }, 502, headers);
    const minuteBuckets = new Map();
    for (const record of records) {
      const minute = Math.floor(record.time / 60000) * 60000;
      const bucket = minuteBuckets.get(minute) || { time: minute, sum: 0, sample_count_200ms: 0, second_sum: 0, sample_count: 0 };
      bucket.sum += record.value;
      bucket.sample_count_200ms++;
      if (record.time % 1000 === 0) {
        bucket.second_sum += record.value;
        bucket.sample_count++;
      }
      minuteBuckets.set(minute, bucket);
    }
    const minuteRecords = [...minuteBuckets.values()].sort((a, b) => a.time - b.time)
      .map(bucket => ({ time: bucket.time,
        value: bucket.sample_count ? bucket.second_sum / bucket.sample_count : bucket.sum / bucket.sample_count_200ms,
        sample_count: bucket.sample_count, sample_count_200ms: bucket.sample_count_200ms,
        average_200ms: bucket.sum / bucket.sample_count_200ms }));
    const entry = { hour_utc: hour, fetched_at: new Date().toISOString(),
      source_records_found: records.length, records: minuteRecords };
    try {
      await env.BRTI_HISTORY.put(key, JSON.stringify(entry), { expirationTtl: 2592000 });
    } catch (error) {
      return json({ ok: false, stage: "storage-write", error: String(error.message || error).slice(0, 200),
        records_found: records.length }, 503, headers);
    }
    return json({ ok: true, benchmark: "BRTI", hour_utc: hour, source_records_found: records.length,
      records_found: minuteRecords.length, fetched_at: entry.fetched_at, cached: false, records: minuteRecords }, 200, headers);
  } catch (error) {
    return json({ ok: false, stage: "worker-signing-or-fetch",
      error: String(error && error.message || "Unknown signing or network error").slice(0, 240) }, 500, headers);
  }
}

async function runBrtiCurrent(env, headers) {
  const path = "/trade-api/v2/cfbenchmarks/values";
  try {
    const authHeaders = await signKalshiRequest(env, String(Date.now()), path);
    const url = new URL(CF_BENCHMARK_API + path);
    url.searchParams.set("id", "BRTI");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let upstream;
    try { upstream = await fetch(url.toString(), { method: "GET", headers: authHeaders,
      signal: controller.signal, cf: { cacheTtl: 0, cacheEverything: false } }); }
    finally { clearTimeout(timeout); }
    const raw = await upstream.text();
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { return json({ ok: false, stage: "upstream-response", upstream_status: upstream.status,
      response_preview: raw.slice(0, 1000) }, upstream.ok ? 502 : upstream.status, headers); }
    if (!upstream.ok) return json({ ok: false, stage: "cfbenchmarks-api",
      upstream_status: upstream.status, response: parsed }, upstream.status, headers);
    const records = (findLargestArray(parsed) || [])
      .map(record => ({ time: Number(record && record.time), value: Number(record && record.value) }))
      .filter(record => Number.isFinite(record.time) && Number.isFinite(record.value))
      .sort((a, b) => a.time - b.time).slice(-300);
    if (!records.length) return json({ ok: false, stage: "data-validation",
      error: "No current BRTI time/value records returned" }, 502, headers);
    return json({ ok: true, benchmark: "BRTI", records_found: records.length,
      first_time: records[0].time, last_time: records[records.length - 1].time,
      records }, 200, headers);
  } catch (error) {
    return json({ ok: false, stage: "worker-signing-or-fetch",
      error: String(error && error.message || "Unknown signing or network error").slice(0, 240) }, 500, headers);
  }
}

async function runBrtiCurrentTest(env, headers) {
  const path = "/trade-api/v2/cfbenchmarks/values";
  const timestamp = String(Date.now());
  try {
    const authHeaders = await signKalshiRequest(env, timestamp, path);
    const url = new URL(CF_BENCHMARK_API + path);
    url.searchParams.set("id", "BRTI");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let upstream;
    try {
      upstream = await fetch(url.toString(), {
        method: "GET",
        headers: authHeaders,
        signal: controller.signal,
        cf: { cacheTtl: 0, cacheEverything: false }
      });
    } finally {
      clearTimeout(timeout);
    }
    const raw = await upstream.text();
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return json({
        ok: false,
        stage: "upstream-response",
        upstream_status: upstream.status,
        response_preview: raw.slice(0, 1200)
      }, upstream.ok ? 502 : upstream.status, headers);
    }
    if (!upstream.ok) {
      return json({
        ok: false,
        stage: "kalshi-api",
        upstream_status: upstream.status,
        response: parsed
      }, upstream.status, headers);
    }
    const samples = findLargestArray(parsed);
    return json({
      ok: true,
      test: "authenticated CF Benchmarks current BRTI values",
      benchmark: "BRTI",
      upstream_status: upstream.status,
      top_level_fields: Object.keys(parsed || {}),
      records_found: samples ? samples.length : null,
      first_records: samples ? samples.slice(0, 3) : null,
      last_records: samples && samples.length > 3 ? samples.slice(-3) : null,
      response_preview: JSON.stringify(parsed).slice(0, 1200),
      note: "Read-only diagnostic. No Kalshi contract quotes or Coinbase data are used."
    }, 200, headers);
  } catch (error) {
    const message = error && typeof error.message === "string" ? error.message : "Unknown signing or network error";
    return json({
      ok: false,
      stage: "worker-signing-or-fetch",
      error: message.slice(0, 240)
    }, 500, headers);
  }
}

async function proxyKalshiWebSocket(request, env, ticker) {
  const path = "/trade-api/ws/v2";
  const timestamp = String(Date.now());
  let authHeaders;
  try {
    authHeaders = await signKalshiRequest(env, timestamp, path);
  } catch (error) {
    return json({ error: "Kalshi WebSocket authentication setup failed", detail: String(error.message || error).slice(0, 180) }, 502, corsHeaders(request.headers.get("Origin") || ""));
  }

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();

  try {
    const upstreamResponse = await fetch("https://api.elections.kalshi.com" + path, {
      method: "GET",
      headers: { ...authHeaders, "Upgrade": "websocket" }
    });
    const upstream = upstreamResponse.webSocket;
    if (!upstream) {
      server.close(1011, "Kalshi WebSocket upgrade failed");
      return json({ error: "Kalshi WebSocket upgrade failed", upstream_status: upstreamResponse.status }, 502,
        corsHeaders(request.headers.get("Origin") || ""));
    }
    upstream.accept();

    const closeBoth = (code, reason) => {
      try { server.close(code || 1000, reason || ""); } catch {}
      try { upstream.close(code || 1000, reason || ""); } catch {}
    };
    server.addEventListener("message", event => {
      try {
        const command = JSON.parse(event.data);
        const requestedMarkets = command && command.params && command.params.market_tickers;
        const channels = command && command.params && command.params.channels;
        const allowedChannels = new Set(["orderbook_delta", "ticker", "trade"]);
        const isAllowedSubscribe = command && command.cmd === "subscribe" &&
          Array.isArray(channels) && channels.length >= 1 &&
          channels.every(channel => allowedChannels.has(channel)) &&
          Array.isArray(requestedMarkets) && requestedMarkets.length === 1 &&
          String(requestedMarkets[0]).toUpperCase() === ticker;
        if (!isAllowedSubscribe) {
          closeBoth(1008, "Only the validated BTC 15-minute order book subscription is allowed");
          return;
        }
        upstream.send(event.data);
      } catch {
        closeBoth(1008, "Invalid WebSocket subscription command");
      }
    });
    upstream.addEventListener("message", event => {
      try { server.send(event.data); } catch { closeBoth(1011, "Client send failed"); }
    });
    server.addEventListener("close", event => {
      try { upstream.close(event.code || 1000, event.reason || ""); } catch {}
    });
    upstream.addEventListener("close", event => {
      try { server.close(event.code || 1000, event.reason || ""); } catch {}
    });
    server.addEventListener("error", () => closeBoth(1011, "Client WebSocket error"));
    upstream.addEventListener("error", () => closeBoth(1011, "Kalshi WebSocket error"));

    // The browser sends the subscribe command after this authenticated,
    // server-side handshake. The ticker is validated before the tunnel opens.
    return new Response(null, { status: 101, webSocket: client });
  } catch (error) {
    try { server.close(1011, "Kalshi connection failed"); } catch {}
    return json({ error: "Kalshi WebSocket connection failed", detail: String(error.message || error).slice(0, 180) }, 502,
      corsHeaders(request.headers.get("Origin") || ""));
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const headers = corsHeaders(origin);
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return json({ error: "Origin not allowed" }, 403, headers);
    }
    if (request.method === "OPTIONS") {
      return reply(null, 204, headers);
    }
    if (request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const wsUrl = new URL(request.url);
      const wsRoute = allowedRoute(wsUrl.pathname, wsUrl.searchParams);
      if (!wsRoute || !wsRoute.kalshiWs) return json({ error: "WebSocket route or market not allowed" }, 400, headers);
      return proxyKalshiWebSocket(request, env, wsRoute.ticker);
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
    if (route.brtiTest) return runBrtiHistoryTest(env, headers);
    if (route.brtiCurrentTest) return runBrtiCurrentTest(env, headers);
    if (route.brtiHour) return runBrtiHour(env, headers, route.hour);
    if (route.brtiCurrent) return runBrtiCurrent(env, headers);
    if (route.brtiSettlementTest) return runBrtiSettlementTest(env, headers);
    if (route.brtiSettlementBatchTest) return runBrtiSettlementBatchTest(env, headers);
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
