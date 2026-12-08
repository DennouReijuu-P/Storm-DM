// Cloudflare Worker entry point. The D1 binding is env.DB (see wrangler.toml).
// A daily cron trigger purges expired messages (acked + 30 days, unacked + 90 days).

import { createApp } from "./core.js";
import { D1Store } from "./d1store.js";

export default {
  async fetch(request, env) {
    const app = createApp(new D1Store(env.DB));
    return app.fetch(request);
  },
  async scheduled(event, env, ctx) {
    const app = createApp(new D1Store(env.DB));
    ctx.waitUntil(app.purgeExpired());
  },
};
