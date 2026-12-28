export default {
  async fetch(request) {
    let target;
    try { target = new URL(new URL(request.url).searchParams.get("proxy")); }
    catch { return new Response("Use ?proxy=<TMDB link>", { status: 400 }); }
    const allowed = ["api.themoviedb.org", "image.tmdb.org"];
    if (request.method !== "GET" || target.protocol !== "https:" || !allowed.includes(target.hostname))
      return new Response("Blocked", { status: 403 });
    const res = await fetch(target);
    const headers = new Headers(res.headers);
    headers.set("Access-Control-Allow-Origin", "*");
    return new Response(res.body, { status: res.status, headers });
  }
};
