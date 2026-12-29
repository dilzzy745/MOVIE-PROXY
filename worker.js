const TMDB_API_KEY = "f6b751485424dfaf5343f71c9ce97f49";
const TMDB_BASE = "https://api.themoviedb.org/3";
const MAX_STALE = 7 * 24 * 60 * 60;

// MoviesHub — piracy aggregator. Enable only if you own the site
// or have written permission. Never expose publicly.
const MH_BASE = "https://www.movieshub.in";
const MH_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
  "Referer": MH_BASE + "/",
  "Accept": "application/json, text/plain, */*"
};
const MH_TIMEOUT_MS = 12000;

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
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", ...extra }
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
    await cache.put(key, new Response(body, { status: 200, headers }));
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// MoviesHub helpers
// ---------------------------------------------------------------------------
async function mhFetch(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), MH_TIMEOUT_MS);
  try {
    return await fetch(url, {
      headers: MH_HEADERS,
      signal: ctrl.signal,
      cf: { cacheTtl: 0, cacheEverything: false }
    });
  } finally {
    clearTimeout(t);
  }
}

async function mhCatalog(query, limit = 20) {
  const u = new URL(`${MH_BASE}/api/catalog`);
  u.searchParams.set("page", "1");
  u.searchParams.set("limit", String(limit));
  u.searchParams.set("q", query);
  try {
    const r = await mhFetch(u.toString());
    if (!r.ok) return [];
    const data = await r.json();
    return Array.isArray(data.items) ? data.items : [];
  } catch (_) { return []; }
}

async function mhExtract(slug, index = 0) {
  const u = new URL(`${MH_BASE}/api/extract-downloads`);
  u.searchParams.set("slug", slug);
  u.searchParams.set("index", String(index));
  try {
    const r = await mhFetch(u.toString());
    if (!r.ok) return [];
    const d = await r.json();
    return d && d.extracted && Array.isArray(d.links) ? d.links : [];
  } catch (_) { return []; }
}

function mhScore(item, title, year) {
  let s = 0;
  const itT = String(item.title || "").toLowerCase();
  const itY = String(item.year || "");
  if (title && itT.includes(title.toLowerCase())) s += 2;
  if (year && year === itY) s += 3;
  return s;
}

async function mhLookup(title, year, index = 0) {
  const items = await mhCatalog(title);
  if (!items.length) return { slug: null, candidates: [], links: [] };
  const ranked = [...items].sort(
    (a, b) => mhScore(b, title, year) - mhScore(a, title, year)
  );
  const best = ranked[0];
  const links = await mhExtract(best.slug, index);
  return {
    slug: best.slug,
    matched_title: best.title,
    matched_year: best.year,
    candidates: ranked.slice(0, 5).map(x => x.slug),
    links
  };
}

// ---------------------------------------------------------------------------
// TMDB fetch (cached via the same edge cache the passthrough uses)
// ---------------------------------------------------------------------------
async function fetchTmdbMovie(movieId, cache, ctx) {
  const url = `${TMDB_BASE}/movie/${movieId}?api_key=${TMDB_API_KEY}`;
  const cacheKey = new Request(`https://tmdb.local/movie/${movieId}`);

  const cached = await cache.match(cacheKey);
  const now = Date.now();
  if (cached) {
    const fetchedAt = Number(cached.headers.get("X-MD-Fetched-At") || 0);
    const age = fetchedAt ? (now - fetchedAt) / 1000 : Infinity;
    if (age <= 3600) return JSON.parse(await cached.text());
    if (age <= MAX_STALE) {
      ctx.waitUntil(
        (async () => {
          try {
            const r = await fetch(url, { headers: { Accept: "application/json" } });
            if (!r.ok) return;
            const b = await r.text();
            await cache.put(cacheKey, new Response(b, {
              status: 200,
              headers: { "Content-Type": "application/json", "X-MD-Fetched-At": String(Date.now()) }
            }));
          } catch (_) {}
        })()
      );
      return JSON.parse(await cached.text());
    }
  }

  const r = await fetch(url, { headers: { Accept: "application/json" } });
  if (!r.ok) return null;
  const body = await r.text();
  ctx.waitUntil(
    cache.put(cacheKey, new Response(body, {
      status: 200,
      headers: { "Content-Type": "application/json", "X-MD-Fetched-At": String(now) }
    }))
  );
  return JSON.parse(body);
}

// ---------------------------------------------------------------------------
// /download/<tmdb_id>
// ---------------------------------------------------------------------------
async function handleDownload(movieId, incoming, cache, ctx) {
  if (!/^\d+$/.test(movieId)) {
    return makeResponse(JSON.stringify({ error: "invalid movie id" }), 400);
  }
  const index = Number(incoming.searchParams.get("index") || 0);

  const tmdb = await fetchTmdbMovie(movieId, cache, ctx);
  if (!tmdb) {
    return makeResponse(JSON.stringify({ error: "tmdb lookup failed" }), 502);
  }

  const title = tmdb.title || tmdb.original_title || "";
  const year = String(tmdb.release_date || "").slice(0, 4);
  if (!title) {
    return makeResponse(JSON.stringify({ error: "no title on tmdb record" }), 422);
  }

  const result = await mhLookup(title, year, index);

  return makeResponse(JSON.stringify({
    tmdb_id: movieId,
    title,
    year,
    tmdb_poster: tmdb.poster_path
      ? `https://image.tmdb.org/t/p/w500${tmdb.poster_path}`
      : null,
    slug: result.slug,
    matched_title: result.matched_title || null,
    matched_year: result.matched_year || null,
    candidates: result.candidates,
    links: result.links,
    count: result.links.length
  }), 200);
}

// ---------------------------------------------------------------------------
// Worker entry
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (request.method !== "GET") {
      return makeResponse(JSON.stringify({ error: "Method not allowed" }), 405);
    }

    const incoming = new URL(request.url);
    const path = incoming.pathname.replace(/^\/+/, "");
    const cache = caches.default;

    // ===== /download/<tmdb_id> =====
    const dlMatch = path.match(/^download\/(\d+)\/?$/);
    if (dlMatch) {
      return handleDownload(dlMatch[1], incoming, cache, ctx);
    }

    // ===== /mh/* (raw MoviesHub passthrough for debugging) =====
    if (path === "mh/catalog" || path === "mh/extract") {
      const q = incoming.searchParams.get("q");
      const slug = incoming.searchParams.get("slug");
      const index = Number(incoming.searchParams.get("index") || 0);
      if (path === "mh/catalog") {
        if (!q) return makeResponse(JSON.stringify({ error: "missing q" }), 400);
        return makeResponse(JSON.stringify({ items: await mhCatalog(q) }), 200);
      }
      if (!slug) return makeResponse(JSON.stringify({ error: "missing slug" }), 400);
      return makeResponse(JSON.stringify({ slug, index, links: await mhExtract(slug, index) }), 200);
    }

    // ===== TMDB passthrough (unchanged) =====
    if (!TMDB_API_KEY || TMDB_API_KEY === "PASTE_YOUR_TMDB_API_KEY_HERE") {
      return makeResponse(JSON.stringify({ error: "TMDB API key not configured" }), 500);
    }
    if (!path.startsWith("3/") || path.includes("..") || path.includes("\\")) {
      return makeResponse(JSON.stringify({ error: "Invalid API path" }), 400);
    }

    const tmdbURL = new URL(`${TMDB_BASE}/${path.slice(2)}`);
    for (const [key, value] of incoming.searchParams) {
      if (key.toLowerCase() !== "api_key") tmdbURL.searchParams.append(key, value);
    }
    tmdbURL.searchParams.set("api_key", TMDB_API_KEY);

    const cacheURL = new URL(request.url);
    cacheURL.searchParams.delete("api_key");
    const cacheKey = new Request(cacheURL.toString());

    const ttl = getTTL(path);
    const now = Date.now();
    let cached = await cache.match(cacheKey);

    if (cached) {
      const fetchedAt = Number(cached.headers.get("X-MD-Fetched-At") || 0);
      const age = fetchedAt ? (now - fetchedAt) / 1000 : Infinity;
      if (age <= ttl) {
        return makeResponse(await cached.text(), 200, { "X-MD-Cache": "HIT" });
      }
      if (age <= MAX_STALE) {
        ctx.waitUntil(refreshCache(tmdbURL.toString(), cache, cacheKey));
        return makeResponse(await cached.text(), 200, { "X-MD-Cache": "STALE" });
      }
    }

    try {
      const upstream = await fetch(tmdbURL.toString(), { headers: { Accept: "application/json" } });
      if (!upstream.ok) {
        if (cached) return makeResponse(await cached.text(), 200, { "X-MD-Cache": "STALE-ERROR" });
        return makeResponse(await upstream.text(), upstream.status);
      }
      const body = await upstream.text();
      const cacheResponse = new Response(body, {
        status: 200,
        headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "X-MD-Fetched-At": String(now) }
      });
      ctx.waitUntil(cache.put(cacheKey, cacheResponse));
      return makeResponse(body, 200, { "X-MD-Cache": "MISS" });
    } catch (error) {
      if (cached) return makeResponse(await cached.text(), 200, { "X-MD-Cache": "STALE-ERROR" });
      return makeResponse(JSON.stringify({ error: "TMDB connection failed" }), 502);
    }
  }
};
