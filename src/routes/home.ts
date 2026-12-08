import { Router } from "express";

const REPO_URL = "https://github.com/tanvikohar/payments-ledger";

const ENDPOINTS = [
  { method: "GET", path: "/health", description: "200 if the API can reach its database, 503 if not" },
  { method: "POST", path: "/accounts", description: "Create an account" },
  { method: "GET", path: "/accounts/:id", description: "Get an account and its balance" },
  { method: "POST", path: "/transfers", description: "Move money (requires an Idempotency-Key header)" },
];

const SUMMARY =
  "A payments ledger API that stays correct under concurrent load: no double-spending, " +
  "no overdrafts, no deadlocks, and no duplicate payments on retry.";

// Static text only: nothing from the request is ever inserted, so there's
// nothing to escape and no way to inject HTML.
const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>payments-ledger API</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 42rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; color: #1a1a1a; }
  code, pre { font-family: ui-monospace, monospace; background: #f3f3f3; border-radius: 4px; }
  code { padding: 0.1rem 0.3rem; }
  pre { padding: 0.75rem; overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; }
  td { padding: 0.35rem 0.5rem; border-bottom: 1px solid #ddd; vertical-align: top; }
</style>
</head>
<body>
<h1>payments-ledger API</h1>
<p>${SUMMARY}</p>
<p>This is a backend service with no user interface: other programs call it over HTTP.
Source code, design decisions and tests: <a href="${REPO_URL}">${REPO_URL}</a></p>
<h2>Endpoints</h2>
<table>
${ENDPOINTS.map((e) => `<tr><td><code>${e.method} ${e.path}</code></td><td>${e.description}</td></tr>`).join("\n")}
</table>
<p>Check it's running: <a href="/health">/health</a></p>
<h2>Try it</h2>
<pre>curl -X POST $URL/accounts -H 'content-type: application/json' \\
  -d '{"name":"Alice","initialBalanceCents":10000}'</pre>
<p>This is a public demo with fake money and no login. Data may be reset at any time.</p>
</body>
</html>
`;

export function homeRouter(): Router {
  const router = Router();

  router.get("/", (_req, res) => {
    // Content negotiation: a browser asks for text/html explicitly and gets
    // the page. curl and API clients send "*/*" (or nothing), and Express then
    // picks the FIRST type listed here, which is why json comes first.
    const json = () =>
      res.json({ name: "payments-ledger", description: SUMMARY, source: REPO_URL, endpoints: ENDPOINTS });
    res.format({
      json,
      html: () => {
        // The page loads nothing external and runs no scripts; say so to the
        // browser, so even an injected tag couldn't load or run anything.
        res.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
        res.send(HTML);
      },
      default: json,
    });
  });

  return router;
}
