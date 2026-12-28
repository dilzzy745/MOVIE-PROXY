export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isApi = url.pathname.startsWith("/3/");
    if (request.method !== "GET" || (!isApi && !url.pathname.startsWith("/t/p/")))
      return new Response("Not found", { status: 404 });
    const target = new URL((isApi ? "https://api.themoviedb.org" : "https://image.tmdb.org") + url.pathname + url.search);
    if (isApi) target.searchParams.set("api_key", env.TMDB_KEY);
    const res = await fetch(target);
    const headers = new Headers(res.headers);
    headers.set("Access-Control-Allow-Origin", "*");
    return new Response(res.body, { status: res.status, headers });
  }
};
