/**
 * TrapWire by Spookyghost — Cloudflare Worker entry.
 * Serves the hub, privacy page, extension download, and the scan API under /trapwire/*.
 * Live: https://spookyghost.dev/trapwire/
 */
import { handleTrapwire, type TrapwireEnv } from "./trapwire/handler";

export default {
  async fetch(request: Request, env: TrapwireEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "") {
      return new Response(null, { status: 302, headers: { Location: "/trapwire/" } });
    }
    if (url.pathname === "/trapwire" || url.pathname.startsWith("/trapwire/")) {
      return handleTrapwire(request, env, url);
    }
    return new Response("Not found", { status: 404 });
  },
};
