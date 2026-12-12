// The sandbox proxy page behind <SandboxAppFrame> (dashboard-ui/src/public/sandbox/). A srcdoc iframe would inherit the
// site CSP (script-src 'self'), so model-made HTML and MCP Apps load into this page instead: it has its own CSP with no
// network access, is framed only by this site, and is always a sandbox (the CSP `sandbox` directive), even when opened directly.
export const SANDBOX_FRAME_PATH = "/sandbox-frame.html";

/** No connect/frame/form/base: the view can draw and run inline script, nothing else. img-src https: is for remote pictures. */
export const SANDBOX_CONTENT_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: https:; font-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";
export const SANDBOX_FRAME_CSP = `${SANDBOX_CONTENT_CSP}; frame-ancestors 'self'; sandbox allow-scripts`;

export const SANDBOX_FRAME_HEADERS = [
  ["Content-Security-Policy", SANDBOX_FRAME_CSP],
  ["X-Frame-Options", "SAMEORIGIN"],
  ["Cache-Control", "public, max-age=300"],
  ["X-Robots-Tag", "noindex"],
];

// The proxy speaks the MCP Apps sandbox handshake: it announces itself to its parent, takes the HTML once, and writes it
// over itself. Messages from anywhere but the parent window are ignored.
const PROXY = `(function(){var done=false;window.addEventListener("message",function(e){if(done||e.source!==window.parent)return;var m=e.data;if(!m||m.jsonrpc!=="2.0"||m.method!=="ui/notifications/sandbox-resource-ready"||!m.params||typeof m.params.html!=="string")return;done=true;document.open();document.write(m.params.html);document.close();});window.parent.postMessage({jsonrpc:"2.0",method:"ui/notifications/sandbox-proxy-ready",params:{}},"*");})();`;

export const SANDBOX_FRAME_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>sandbox</title></head><body><script>${PROXY}</script></body></html>`;

export function serveSandboxFrame(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  return new Response(request.method === "HEAD" ? null : SANDBOX_FRAME_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
}
