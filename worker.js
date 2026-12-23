// Forwards the page's API calls to the backend, so the browser sees one address and the sign-in
// cookie (SameSite=Strict) works. Every other path is a static file from public/.
const PREFIX = "/api/v1/scraper/kantar/";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(PREFIX)) return env.ASSETS.fetch(request);
    const target = new URL(url.pathname + url.search, env.BACKEND);
    try {
      return await fetch(new Request(target, request), { redirect: "manual" });
    } catch (e) {
      return Response.json({ error: "The server cannot be reached. Try again shortly." }, { status: 502 });
    }
  },
};
