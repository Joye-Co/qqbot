import { handleWebAgent } from "../../src/web-agent/edge-http.js";
import { AGUI_PATH, handleAgui } from "../../src/web-agent/agui.js";

// `deps` is for tests (a fake model, a fixed clock); the Worker passes none.
export function handleAgent(request, env, deps) {
  // #1389: the AG-UI endpoint wraps the chat route above; login, quota and filtering stay there.
  // #1546: it is the only host that turns the card tools on; /api/agent/chat and QQ never do.
  if (new URL(request.url).pathname === AGUI_PATH) return handleAgui(request, (req) => handleWebAgent(req, env, { ...deps, cards: true }));
  return handleWebAgent(request, env, deps);
}
