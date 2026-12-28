
const TMDB_API_KEY = "f6b751485424dfaf5343f71c9ce97f49";

const TMDB_BASE = "https://api.themoviedb.org/3";
const MAX_STALE = 7 * 24 * 60 * 60;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400"
};

function getTTL(path) {
  if (path.includes("/configuration")) return 86400;
  if (/\/(movie|tv)\/\d+/.test(path)) return 3600;
  if (path.includes("/trending/")) return 600;
  if (path.includes("/search/")) return 300;
  if (path.includes("/discover/")) return 900;
  return 600;
}

function makeResponse(body, status, extra = {}) {
  return new Response(body, {
    status,
    headers: {
      ...CORS,
      "Content-Type": "application/json; charset=utf-8",
      ...extra
    }
  });
}

async function refreshCache(url, cache, key) {
  try {
    const response = await fetch(url);

    if (!response.ok) return;

    const headers = {
      ...CORS,
      "Content-Type": "application/json; charset=utf-8",
      "X-MD-Fetched-At": String(Date.now())
    };

    const body = await response.arrayBuffer();

    await cache.put(
      key,
      new Response(body, {
        status: 200,
        headers
      })
    );
  } catch (_) {
    // Keep existing cached data.
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: CORS
      });
    }

    if (request.method !== "GET") {
      return makeResponse(
        JSON.stringify({ error: "Method not allowed" }),
        405
      );
    }

    if (
      !TMDB_API_KEY ||
      TMDB_API_KEY === "PASTE_YOUR_TMDB_API_KEY_HERE"
    ) {
      return makeResponse(
        JSON.stringify({ error: "TMDB API key not configured" }),
        500
      );
    }

    const incoming = new URL(request.url);
    const path = incoming.pathname.replace(/^\/+/, "");

    if (
      !path.startsWith("3/") ||
      path.includes("..") ||
      path.includes("\\")
    ) {
      return makeResponse(
        JSON.stringify({ error: "Invalid API path" }),
        400
      );
    }

    const tmdbURL = new URL(
      `${TMDB_BASE}/${path.slice(2)}`
    );

    for (const [key, value] of incoming.searchParams) {
      if (key.toLowerCase() !== "api_key") {
        tmdbURL.searchParams.append(key, value);
      }
    }

    tmdbURL.searchParams.set("api_key", TMDB_API_KEY);

    // Cloudflare edge cache.
    const cache = caches.default;

    const cacheURL = new URL(request.url);
    cacheURL.searchParams.delete("api_key");

    const cacheKey = new Request(cacheURL.toString());

    const ttl = getTTL(path);
    const now = Date.now();

    let cached = await cache.match(cacheKey);

    if (cached) {
      const fetchedAt = Number(
        cached.headers.get("X-MD-Fetched-At") || 0
      );

      const age = fetchedAt
        ? (now - fetchedAt) / 1000
        : Infinity;

      // Fresh cache.
      if (age <= ttl) {
        return makeResponse(
          await cached.text(),
          200,
          { "X-MD-Cache": "HIT" }
        );
      }

      // Serve stale content immediately.
      if (age <= MAX_STALE) {
        ctx.waitUntil(
          refreshCache(tmdbURL.toString(), cache, cacheKey)
        );

        return makeResponse(
          await cached.text(),
          200,
          { "X-MD-Cache": "STALE" }
        );
      }
    }

    try {
      const upstream = await fetch(tmdbURL.toString(), {
        headers: {
          Accept: "application/json"
        }
      });

      if (!upstream.ok) {
        if (cached) {
          return makeResponse(
            await cached.text(),
            200,
            { "X-MD-Cache": "STALE-ERROR" }
          );
        }

        return makeResponse(
          await upstream.text(),
          upstream.status
        );
      }

      const body = await upstream.text();

      const cacheResponse = new Response(body, {
        status: 200,
        headers: {
          ...CORS,
          "Content-Type": "application/json; charset=utf-8",
          "X-MD-Fetched-At": String(now)
        }
      });

      ctx.waitUntil(
        cache.put(cacheKey, cacheResponse)
      );

      return makeResponse(body, 200, {
        "X-MD-Cache": "MISS"
      });

    } catch (error) {
      if (cached) {
        return makeResponse(
          await cached.text(),
          200,
          { "X-MD-Cache": "STALE-ERROR" }
        );
      }

      return makeResponse(
        JSON.stringify({
          error: "TMDB connection failed"
        }),
        502
      );
    }
  }
};
