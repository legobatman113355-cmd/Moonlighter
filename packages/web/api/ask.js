// Vercel function: POST /api/ask. All the logic is in ask-core.js.
import { createRateLimiter, handleAsk } from "./ask-core.js";

export const config = { maxDuration: 30 };

const limiter = createRateLimiter();

export default async function handler(req, res) {
  const result = await handleAsk(
    { method: req.method, headers: req.headers, body: req.body },
    { env: process.env, fetch: (...args) => globalThis.fetch(...args), limiter },
  );
  res.setHeader("cache-control", "no-store");
  if (result.status === 405) res.setHeader("allow", "POST");
  res.status(result.status).json(result.body);
}
