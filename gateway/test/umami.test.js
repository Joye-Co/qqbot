import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import worker from "../worker/index.js";
import { cspWithUmami, UMAMI_BEFORE_SEND, umamiMark, umamiScript } from "../lib/umami.js";

const HOST = "qq.example";
const SHELL = "<!doctype html><html><head><title>x</title></head><body></body></html>";
const SCRIPT = "https://analytics.example.test/script.js";
const NESTED = "https://analytics.example.test/umami/script.js";
const ID = "11111111-2222-4333-8444-555555555555";
function assets(files = { "/index.html": SHELL, "/assets/app-abcdef12.js": "</head>" }) {
  return { fetch: async (req) => { const body = files[new URL(req.url).pathname]; return body === undefined ? new Response("missing", { status: 404 }) : new Response(body, { status: 200, headers: { "content-length": String(body.length) } }); } };
}
const env = (over = {}) => ({ GATEWAY_KEY: "k", UPSTREAM_ORIGIN: "https://origin.example", ALLOWED_HOSTS: HOST, ASSETS: assets(), ...over });
const req = (path = "/", method = "GET") => new Request(`https://${HOST}${path}`, { method });
const configured = { UMAMI_SCRIPT_URL: SCRIPT, UMAMI_WEBSITE_ID: ID };

test("umami is not loaded when the address or the website id is missing or invalid", async () => {
  const cases = [
    {},
    { UMAMI_SCRIPT_URL: "", UMAMI_WEBSITE_ID: "" },
    { UMAMI_SCRIPT_URL: SCRIPT },
    { UMAMI_WEBSITE_ID: ID },
    { UMAMI_SCRIPT_URL: "http://analytics.example.test/script.js", UMAMI_WEBSITE_ID: ID },
    { UMAMI_SCRIPT_URL: "https://user:pass@analytics.example.test/script.js", UMAMI_WEBSITE_ID: ID },
    { UMAMI_SCRIPT_URL: `${SCRIPT}?x=1`, UMAMI_WEBSITE_ID: ID },
    { UMAMI_SCRIPT_URL: "https://analytics.example.test/", UMAMI_WEBSITE_ID: ID },
    { UMAMI_SCRIPT_URL: "not a url", UMAMI_WEBSITE_ID: ID },
    { UMAMI_SCRIPT_URL: SCRIPT, UMAMI_WEBSITE_ID: "not-a-uuid" },
    { UMAMI_SCRIPT_URL: 1, UMAMI_WEBSITE_ID: ID },
  ];
  for (const over of cases) {
    const res = await worker.fetch(req(), env(over));
    assert.equal(res.status, 200, JSON.stringify(over));
    assert.equal(await res.text(), SHELL, JSON.stringify(over));
    const csp = res.headers.get("content-security-policy");
    assert.match(csp, /script-src 'self';/, JSON.stringify(over));
    assert.match(csp, /connect-src 'self';/, JSON.stringify(over));
    assert.doesNotMatch(csp, /analytics\.example/, JSON.stringify(over));
  }
  assert.equal(umamiScript(undefined), null);
  assert.equal(umamiMark({}), "");
});

test("a configured collector is injected and its origin is allowed on documents only", async () => {
  // /search is a document shell. /entries?id= is an answer page: a failed lookup is 503, not this shell (#1695).
  const res = await worker.fetch(req("/search"), env({ ...configured, UMAMI_SCRIPT_URL: NESTED, UMAMI_DOMAINS: "site.example" }));
  assert.equal(UMAMI_BEFORE_SEND, "qqbotBeforeUmamiSend");
  assert.equal(await res.text(), SHELL.replace("</head>", `<script defer src="${NESTED}" data-website-id="${ID}" data-exclude-hash="true" data-before-send="${UMAMI_BEFORE_SEND}" data-domains="site.example"></script></head>`));
  assert.equal(res.headers.get("content-length"), null, "the rewritten shell is not truncated to the old length");
  const csp = res.headers.get("content-security-policy");
  assert.match(csp, /script-src 'self' https:\/\/analytics\.example\.test;/);
  assert.match(csp, /connect-src 'self' https:\/\/analytics\.example\.test;/);
  assert.match(csp, /font-src 'self' data:/);
  assert.match(csp, /default-src 'none'/);
  assert.doesNotMatch(csp, /\*/);
  assert.doesNotMatch(csp, /umami\/script\.js/, "the collector origin is allowed, not the script path");
  const asset = await worker.fetch(req("/assets/app-abcdef12.js"), env(configured));
  assert.equal(await asset.text(), "</head>");
  assert.match(asset.headers.get("content-security-policy"), /script-src 'self';/);
  assert.doesNotMatch(asset.headers.get("content-security-policy"), /analytics\.example/);
});

test("debug prints later in the browser and never loads the script, even when the collector is configured", async () => {
  for (const flag of ["1", "true", " TRUE "]) {
    const res = await worker.fetch(req("/search"), env({ ...configured, UMAMI_DEBUG: flag }));
    const html = await res.text();
    assert.match(html, /<meta name="qqbot-umami-debug" content="1"><\/head>/, flag);
    assert.doesNotMatch(html, /script\.js|data-website-id|analytics\.example/, flag);
    const csp = res.headers.get("content-security-policy");
    assert.match(csp, /script-src 'self';/, flag);
    assert.doesNotMatch(csp, /analytics\.example/, flag);
  }
  const off = await worker.fetch(req(), env({ UMAMI_DEBUG: "0" }));
  assert.equal(await off.text(), SHELL);
});

test("the access cookie mark and the collector can both be added", async () => {
  const res = await worker.fetch(req("/home"), env({ ...configured, ACCESS_TEAM_DOMAIN: "team.example", ACCESS_AUD: "aud" }));
  const html = await res.text();
  assert.match(html, /qqbot-public-credentials/);
  assert.match(html, new RegExp(`data-website-id="${ID}"`));
  assert.ok(html.indexOf("qqbot-public-credentials") < html.indexOf("data-website-id"));
});

test("csp helper leaves an unconfigured policy alone", () => {
  const csp = "default-src 'none'; script-src 'self'; connect-src 'self'";
  assert.equal(cspWithUmami(csp, ""), csp);
  assert.equal(cspWithUmami(csp, "https://analytics.example.test"), "default-src 'none'; script-src 'self' https://analytics.example.test; connect-src 'self' https://analytics.example.test");
  const page = "script-src 'self'; connect-src 'self'";
  const both = cspWithUmami(page, "https://analytics.example.test");
  assert.match(both, /script-src 'self' https:\/\/analytics\.example\.test/);
  assert.match(both, /connect-src 'self' https:\/\/analytics\.example\.test/);
});
