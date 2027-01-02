const TMDB_API_KEY = "f6b751485424dfaf5343f71c9ce97f49";
const TMDB_BASE = "https://api.themoviedb.org/3";
const MAX_STALE = 7 * 24 * 60 * 60;

// ---------------------------------------------------------------------------
// Origin allowlist — only these sites may call the worker.
// ---------------------------------------------------------------------------
const ALLOWED_ORIGINS = [
  "https://flixdekho.in",
  "https://www.flixdekho.in",
  "https://flixdekho.pages.dev"
];
// Any *.flixdekho.pages.dev preview subdomain is also allowed.
const ALLOWED_ORIGIN_PATTERNS = [
  /^https:\/\/[a-z0-9-]+\.flixdekho\.pages\.dev$/i
];

function isAllowedOrigin(origin) {
  if (!origin) return false;
  const o = String(origin).trim().replace(/\/$/, "");
  if (ALLOWED_ORIGINS.includes(o)) return true;
  return ALLOWED_ORIGIN_PATTERNS.some(re => re.test(o));
}

function corsHeadersFor(origin) {
  const allow = isAllowedOrigin(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

// MoviesHub — piracy aggregator. Enable only if you own the site
// or have written permission. Never expose publicly.
const MH_BASE = "https://www.movieshub.in";
const MH_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
  "Referer": MH_BASE + "/",
  "Accept": "application/json, text/plain, */*"
};
const MH_TIMEOUT_MS = 12000;

function getTTL(path) {
  if (path.includes("/configuration")) return 86400;
  if (/\/(movie|tv)\/\d+/.test(path)) return 3600;
  if (path.includes("/trending/")) return 600;
  if (path.includes("/search/")) return 300;
  if (path.includes("/discover/")) return 900;
  return 600;
}

function makeResponse(body, status, extra = {}, origin = null) {
  return new Response(body, {
    status,
    headers: {
      ...corsHeadersFor(origin),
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
      "Content-Type": "application/json; charset=utf-8",
      "X-MD-Fetched-At": String(Date.now())
    };
    const body = await response.arrayBuffer();
    await cache.put(key, new Response(body, { status: 200, headers }));
  } catch (_) {}
}

// ===========================================================================
// MoviesHub helpers
// ===========================================================================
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

async function mhCatalog(query, limit = 40) {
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
  if (!slug) return [];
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

function normalize(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

function queryVariants(title, year) {
  const clean = String(title || "").trim();
  if (!clean) return [];
  const noPunct = clean.replace(/[:'’"!?.,\-–—()]/g, " ").replace(/\s+/g, " ").trim();
  const firstWord = clean.split(/[\s:]/)[0];
  const out = new Set();
  if (clean) out.add(clean);
  if (noPunct && noPunct !== clean) out.add(noPunct);
  if (year) {
    out.add(`${noPunct} ${year}`.trim());
    out.add(`${clean} ${year}`.trim());
  }
  if (firstWord && firstWord.length >= 4) out.add(firstWord);
  return [...out];
}

function mhScore(item, title, year) {
  const itT = normalize(item.title);
  const itY = String(item.year || "");
  const wantT = normalize(title);
  let s = 0;
  if (!wantT) return s;

  if (itT.includes(wantT)) s += 10;

  const wantTokens = wantT.split(" ").filter(w => w.length >= 3);
  const haveTokens = new Set(itT.split(" "));
  const hits = wantTokens.filter(w => haveTokens.has(w)).length;
  if (wantTokens.length) s += (hits / wantTokens.length) * 8;

  if (year && itY === year) s += 6;
  else if (year && itY && Math.abs(Number(itY) - Number(year)) <= 1) s += 2;
  if (year && itT.includes(year)) s += 2;

  return s;
}

async function mhLookup(title, year, index = 0) {
  const variants = queryVariants(title, year);
  const seenSlugs = new Set();
  const ranked = [];

  for (const q of variants) {
    const items = await mhCatalog(q);
    for (const it of items) {
      if (!it.slug || seenSlugs.has(it.slug)) continue;
      seenSlugs.add(it.slug);
      ranked.push({ item: it, score: mhScore(it, title, year) });
    }
    if (ranked.some(r => r.score >= 14)) break;
  }

  ranked.sort((a, b) => b.score - a.score);
  const topCandidates = ranked.slice(0, 8);

  for (const { item } of topCandidates) {
    const links = await mhExtract(item.slug, index);
    if (links.length) {
      return {
        slug: item.slug,
        matched_title: item.title,
        matched_year: item.year,
        candidates: topCandidates.map(x => x.item.slug),
        links
      };
    }
  }

  return {
    slug: topCandidates[0]?.item?.slug || null,
    matched_title: topCandidates[0]?.item?.title || null,
    matched_year: topCandidates[0]?.item?.year || null,
    candidates: topCandidates.map(x => x.item.slug),
    links: []
  };
}

// ===========================================================================
// TMDB fetch (cached)
// ===========================================================================
async function fetchTmdbTitle(type, id, cache, ctx) {
  const url = `${TMDB_BASE}/${type}/${id}?api_key=${TMDB_API_KEY}`;
  const cacheKey = new Request(`https://tmdb.local/${type}/${id}`);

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

// ===========================================================================
// Download handler
// ===========================================================================
async function handleDownload(type, movieId, incoming, cache, ctx, origin) {
  if (!/^\d+$/.test(movieId)) {
    return makeResponse(JSON.stringify({ error: "invalid id" }), 400, {}, origin);
  }
  if (type !== "movie" && type !== "tv") {
    return makeResponse(JSON.stringify({ error: "invalid type" }), 400, {}, origin);
  }

  const index = Number(incoming.searchParams.get("index") || 0);

  const tmdb = await fetchTmdbTitle(type, movieId, cache, ctx);
  if (!tmdb) {
    return makeResponse(JSON.stringify({ error: "tmdb lookup failed" }), 502, {}, origin);
  }

  const title = tmdb.title || tmdb.name || tmdb.original_title || tmdb.original_name || "";
  const year = String(tmdb.release_date || tmdb.first_air_date || "").slice(0, 4);

  if (!title) {
    return makeResponse(JSON.stringify({ error: "no title on tmdb record" }), 422, {}, origin);
  }

  const result = await mhLookup(title, year, index);

  return makeResponse(JSON.stringify({
    tmdb_id: movieId,
    type,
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
  }), 200, {}, origin);
}

// ===========================================================================
// Worker entry
// ===========================================================================
export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const allowed = isAllowedOrigin(origin);

    // Preflight — browser CORS handshake
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeadersFor(origin) });
    }

    // Only allow listed origins. Server-to-server / curl with no Origin header
    // is allowed (private testing); browser calls from other sites are blocked.
    if (origin && !allowed) {
      return new Response(
        JSON.stringify({ error: "origin not allowed", origin }),
        {
          status: 403,
          headers: {
            ...corsHeadersFor(origin),
            "Content-Type": "application/json; charset=utf-8"
          }
        }
      );
    }

    if (request.method !== "GET") {
      return makeResponse(JSON.stringify({ error: "Method not allowed" }), 405, {}, origin);
    }

    const incoming = new URL(request.url);
    const path = incoming.pathname.replace(/^\/+/, "");
    const cache = caches.default;

    // ===== /download/<id> or /download/movie/<id> or /download/tv/<id> =====
    const dlTyped = path.match(/^download\/(movie|tv)\/(\d+)\/?$/);
    if (dlTyped) {
      return handleDownload(dlTyped[1], dlTyped[2], incoming, cache, ctx, origin);
    }
    const dlMovie = path.match(/^download\/(\d+)\/?$/);
    if (dlMovie) {
      return handleDownload("movie", dlMovie[1], incoming, cache, ctx, origin);
    }

    // ===== /mh/* (raw MoviesHub passthrough for debugging) =====
    if (path === "mh/catalog" || path === "mh/extract") {
      const q = incoming.searchParams.get("q");
      const slug = incoming.searchParams.get("slug");
      const index = Number(incoming.searchParams.get("index") || 0);
      if (path === "mh/catalog") {
        if (!q) return makeResponse(JSON.stringify({ error: "missing q" }), 400, {}, origin);
        return makeResponse(JSON.stringify({ items: await mhCatalog(q) }), 200, {}, origin);
      }
      if (!slug) return makeResponse(JSON.stringify({ error: "missing slug" }), 400, {}, origin);
      return makeResponse(JSON.stringify({ slug, index, links: await mhExtract(slug, index) }), 200, {}, origin);
    }

    // ===== TMDB passthrough =====
    if (!TMDB_API_KEY || TMDB_API_KEY === "PASTE_YOUR_TMDB_API_KEY_HERE") {
      return makeResponse(JSON.stringify({ error: "TMDB API key not configured" }), 500, {}, origin);
    }
    if (!path.startsWith("3/") || path.includes("..") || path.includes("\\")) {
      return makeResponse(JSON.stringify({ error: "Invalid API path" }), 400, {}, origin);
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
        return makeResponse(await cached.text(), 200, { "X-MD-Cache": "HIT" }, origin);
      }
      if (age <= MAX_STALE) {
        ctx.waitUntil(refreshCache(tmdbURL.toString(), cache, cacheKey));
        return makeResponse(await cached.text(), 200, { "X-MD-Cache": "STALE" }, origin);
      }
    }

    try {
      const upstream = await fetch(tmdbURL.toString(), { headers: { Accept: "application/json" } });
      if (!upstream.ok) {
        if (cached) return makeResponse(await cached.text(), 200, { "X-MD-Cache": "STALE-ERROR" }, origin);
        return makeResponse(await upstream.text(), upstream.status, {}, origin);
      }
      const body = await upstream.text();
      const cacheResponse = new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8", "X-MD-Fetched-At": String(now) }
      });
      ctx.waitUntil(cache.put(cacheKey, cacheResponse));
      return makeResponse(body, 200, { "X-MD-Cache": "MISS" }, origin);
    } catch (error) {
      if (cached) return makeResponse(await cached.text(), 200, { "X-MD-Cache": "STALE-ERROR" }, origin);
      return makeResponse(JSON.stringify({ error: "TMDB connection failed" }), 502, {}, origin);
    }
  }
};
