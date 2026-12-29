/** OpenClaw bridge plugin. OpenClaw uses an in-process TypeScript plugin system (not a subprocess-hook config format like Codex/Gemini): a `.ts` file registered in `~/.openclaw/openclaw.json`, loaded and executed by the OpenClaw gateway itself. This template is dropped onto disk verbatim by `./openclaw_install.ts`'s {@link installOpenclaw}; it is never imported or executed by token-goat itself. Verified against two independent sources: - A live fetch of docs.openclaw.ai/plugins/hooks, /plugins/sdk-setup, and the gateway configuration reference (this session): confirms `before_tool_call`/`after_tool_call` exist with the exact block/rewrite-params shape used below, `definePluginEntry` is the real registration entry point, and `plugins.load.paths` + `plugins.entries.<id>` (no `path` field -- the plugin's own declared `id` is the join key) is the current two-part config schema `./openclaw_install.ts` writes. - An earlier, independent verification against OpenClaw's own `aristotle-agent/types.ts` source (prior session, `reference-openclaw-api` memory): confirms `register()` must be synchronous (`api.on()` handlers may be async) and the `before_tool_call` event shape (`{toolName, toolCallId, params}`). That pass also claimed `event.params` keys were already snake_case (`file_path`, `command`, ...), which turned out to be wrong for the path-carrying tools: OpenClaw's own tool input schemas (openclaw/openclaw src/agents/sessions/tools/read-tool-contract.ts, edit.ts, bash.ts) declare `path` for read/edit/write and `command`/`timeout` for bash. So `command` really did line up with token-goat's key, but `file_path` never arrived, and every Read/Edit/Write hook that calls getFilePath() (re-read denial, image shrink, post-edit indexing) silently no-opped. PATH_ARG_TOOLS/toToolInput below fix that by ADDING the canonical `file_path` alongside the original `path` (the Copilot shim's remapToolInput convention) rather than renaming it -- renaming an already-correct key is the bug the Gemini bridge shipped with initially (`GEMINI_INPUT_KEY_MAP`), and keeping the original key means a wrong mapping degrades to the old no-op rather than corrupting the call. What's still genuinely unverified against a live OpenClaw instance (no instance was available this pass -- see README's "openclaw users" section and this bridge's own follow-up note): the exact current built-in tool-name list (the sources disagree -- `grep`/`glob`/`webfetch`/`apply_patch`/`exec` per the older source vs. `web_search`/`web_fetch` per the fresher docs vs. `read`/`bash`/`edit`/`write`/`grep`/`find`/`ls` per openclaw/openclaw's own sessions/tools ToolName union, whose bash.ts registers `name: "bash"`, not `exec`; TOOL_TO_TG below includes every spelling, since an unmatched key is harmless no-op, not a wrong guess), and whether tool-call context (`ctx`) actually carries a stable per-session identifier (the older source says OpenClaw "has no session concept"; this session's fresh research found `ctx.sessionId`/`ctx.sessionKey` on general agent hook contexts -- both are tried below, falling back to a per-process pseudo-id if neither is present). Compaction hooks (`before_compaction`/`after_compaction`) are observation-only in OpenClaw's SDK: there is no return-value channel to inject a manifest into the next turn the way pi's `session_compact` -> `pi.sendMessage(...)` does. This bridge still calls `pre_compact` so token-goat's own session-cache bookkeeping stays in sync with real compaction events, but it cannot re-inject a manifest. */
import { BRIDGE_RELAY_JS } from "./relay_block.js";
import { MATERIALIZE_SHRUNK_IMAGE_JS } from "./shrink_block.js";

export const OPENCLAW_PLUGIN_SCRIPT = `// token-goat bridge plugin for OpenClaw
// Bridges OpenClaw's tool-call and session hooks to token-goat's subprocess
// hook protocol. https://github.com/DFKHelper/token-goat
//
// NOTE ON PARAMETER SHAPES: OpenClaw's bash tool really does use token-goat's own key names (command/timeout), but the path-carrying tools (read/edit/write) send the file path under "path", not "file_path" -- read out of OpenClaw's own tool input schemas (src/agents/sessions/tools/read-tool-contract.ts, edit.ts, bash.ts in openclaw/openclaw). toToolInput below ADDS the canonical file_path alongside the original path so token-goat's getFilePath()-based handlers can see it, without renaming anything. The built-in tool NAME list below is broader than any single source confirms, since an unmatched name is a harmless no-op here, not a wrong rewrite.
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// OpenClaw built-in tool names -> token-goat internal tool names.
const TOOL_TO_TG = {
  read: "Read",
  write: "Write",
  edit: "Edit",
  apply_patch: "Edit",
  exec: "Bash",
  bash: "Bash",
  grep: "Grep",
  glob: "Glob",
  find: "Glob",
  webfetch: "WebFetch",
  web_search: "WebSearch",
  web_fetch: "WebFetch",
};

// Tools with a pre_tool_use handler whose output shape this hook can act on: deny (block/blockReason), updatedInput (params rewrite), or the Read image-shrink materialization. Edit/Write have no pre handler at all. Glob (OpenClaw's find) DOES have one -- preGlobDedupHandler in hooks_glob.ts; the old claim here that it has none was stale -- but its only output is an advisory contextOutput hint and before_tool_call has no context channel, so calling it would spawn a hook subprocess per find only to drop the answer; it stays excluded for that reason (matching pi.ts/opencode.ts's corrected note).
const PRE_HOOK_TOOLS = new Set(["Read", "Grep", "Bash", "WebFetch", "WebSearch"]);

// OpenClaw tools whose file path travels under "path" (see the parameter-shapes note above). apply_patch is handled separately: its input is a patch document naming any number of files.
const PATH_ARG_TOOLS = new Set(["read", "write", "edit"]);

// The directory OpenClaw resolves a relative tool path against. Checked against OpenClaw 2026.9.7: its coding tools resolve against the agent workspace (agents.list[].workspace, else agents.defaults.workspace, else the state dir's workspace folder), not the gateway process's own directory, and the tool-call hook context carries only agentId/sessionId/sessionKey/runId/toolCallId, no directory. So the workspace is looked up through the plugin runtime's own resolver, api.runtime.agent.resolveAgentWorkspaceDir(api.runtime.config.current(), agentId). The workspace differs from the resolve base only when a run asked for a separate cwd or runs sandboxed, and neither is visible to a plugin. process.cwd() is the last resort for a runtime without that resolver.
function workspaceFor(api, ctx) {
  if (ctx && typeof ctx.workspaceDir === "string" && ctx.workspaceDir) return ctx.workspaceDir;
  try {
    const rt = api && api.runtime;
    const dir = rt.agent.resolveAgentWorkspaceDir(rt.config.current(), ctx && ctx.agentId);
    if (typeof dir === "string" && dir) return dir;
  } catch {}
  return process.cwd();
}

// The folder a call runs in: a shell call's own workdir (absolute, or relative to the workspace), else the workspace.
function callCwd(toolName, params, base) {
  const workdir = TOOL_TO_TG[toolName] === "Bash" && params && typeof params.workdir === "string" ? params.workdir.trim() : "";
  if (!workdir) return base;
  return workdir.charAt(0) === "/" || /^[A-Za-z]:/.test(workdir) ? workdir : path.resolve(base, workdir);
}

// Turn a tool's raw path argument into the absolute path OpenClaw will open, applying OpenClaw's own rewrites in its order: a leading "@" (a file reference) is dropped unless a file or folder literally named that way exists, a file:// URL becomes a path, and "~", "~/" and, on Windows, "~" plus a backslash expand to the home folder. Without this, a relative path was resolved against whatever directory token-goat happened to run in, so a re-read was never recognised and an edit was never queued for reindexing.
function resolveToolPathArg(raw, base) {
  let p = raw.trim();
  if (p.startsWith("@") && p.length > 1) {
    const first = p.split("/")[0].split(path.sep)[0];
    if (!fs.existsSync(path.resolve(base, p)) && !fs.existsSync(path.resolve(base, first))) p = p.slice(1);
  }
  if (/^file:[/][/]/i.test(p)) {
    try { p = fileURLToPath(p); } catch {}
  }
  if (p === "~") p = os.homedir();
  else if (p.startsWith("~/") || p.startsWith("~" + path.sep)) p = path.join(os.homedir(), p.slice(2));
  return path.resolve(base, p);
}

// apply_patch (params.input, OpenClaw's apply-patch-paths extractApplyPatchTargets) names its files on header lines, leading whitespace allowed, with a rename's "*** Move to: " following its "*** Update File: ".
const PATCH_PATH_HEADERS = ["*** Add File: ", "*** Delete File: ", "*** Update File: ", "*** Move to: "];

function patchTextPaths(patchText) {
  const paths = [];
  if (typeof patchText !== "string") return paths;
  for (const rawLine of patchText.split(String.fromCharCode(10))) {
    const line = rawLine.trimStart();
    for (const header of PATCH_PATH_HEADERS) {
      if (!line.startsWith(header)) continue;
      const p = line.slice(header.length).trim();
      if (p && !paths.includes(p)) paths.push(p);
    }
  }
  return paths;
}

// Build token-goat's tool_input from OpenClaw's params: same object, plus the canonical file_path (absolute, see resolveToolPathArg) added alongside the original path for the tools that carry one, or file_paths for apply_patch. derived is OpenClaw's own resolution of the patch's files (event.derivedPaths), preferred over re-parsing the patch. Never renames or drops a key.
function toToolInput(toolName, params, base, derived) {
  const p = params || {};
  if (PATH_ARG_TOOLS.has(toolName) && typeof p.path === "string" && p.file_path === undefined) {
    return { ...p, file_path: resolveToolPathArg(p.path, base) };
  }
  if (toolName === "apply_patch" && p.file_path === undefined) {
    const files = derived && derived.length ? derived : patchTextPaths(p.input).map((f) => resolveToolPathArg(f, base));
    if (files.length === 1) return { ...p, file_path: files[0], file_paths: files };
    if (files.length > 1) return { ...p, file_paths: files };
  }
  return p;
}

// Pull the additionalContext / systemMessage string out of a hook response, whichever shape it came back as (see the response-contract note in this module's header comment).
function extractContext(resp) {
  if (!resp) return undefined;
  const hso = resp["hookSpecificOutput"];
  if (hso && typeof hso["additionalContext"] === "string") return hso["additionalContext"];
  if (typeof resp["systemMessage"] === "string") return resp["systemMessage"];
  return undefined;
}

${BRIDGE_RELAY_JS}

${MATERIALIZE_SHRUNK_IMAGE_JS}

export default definePluginEntry({
  id: "token-goat",
  name: "token-goat",
  description:
    "Bridges OpenClaw's tool-call and session hooks to token-goat's read-hinting, bash compression, and index-refresh pipeline.",
  register(api) {
    // No confirmed stable per-session id on tool-call context (see module
    // header) -- fall back to a per-process pseudo-id if ctx carries none.
    let sessionId = \`openclaw-\${process.pid}-\${Date.now()}\`;

    api.on("session_start", (event, ctx) => {
      sessionId = (ctx && (ctx.sessionId || ctx.sessionKey)) || sessionId;
    });

    // No forwarding callHook for session_start here (there used to be one):
    // token-goat retired the session_start hook -- it only ever reached a
    // permanent no-op handler (see the removal in src/hooks_session.ts and
    // src/types.ts). The subscription above is kept regardless, because it's
    // OpenClaw's own lifecycle event and is still needed to refresh
    // sessionId for every other bridged call below.

    // No api.on("session_end", ...) here: token-goat's own HOOK_EVENTS
    // (src/types.ts) has no session_end member, so calling it would be the
    // same invented-event-name no-op already found and fixed once for pi's
    // bridge (commit 2f0a15e4). OpenClaw's session_end is a real lifecycle
    // event, but token-goat has no corresponding hook to bridge it to.

    // apply_patch's files as OpenClaw itself resolved them (event.derivedPaths, absolute), keyed by toolCallId: only before_tool_call carries them, and after_tool_call is where the edit is recorded. Capped so a call that never completes cannot grow it without bound.
    const patchPaths = new Map();

    api.on("before_tool_call", async (event, ctx) => {
      const callId = event.toolCallId || (ctx && ctx.toolCallId);
      if (event.toolName === "apply_patch" && callId && Array.isArray(event.derivedPaths)) {
        patchPaths.set(callId, [...event.derivedPaths]);
        if (patchPaths.size > 256) patchPaths.delete(patchPaths.keys().next().value);
      }
      const tg = TOOL_TO_TG[event.toolName];
      if (!tg || !PRE_HOOK_TOOLS.has(tg)) return {};

      const sid = (ctx && (ctx.sessionId || ctx.sessionKey)) || sessionId;
      const base = workspaceFor(api, ctx);
      const resp = await callHook("pre_tool_use", {
        session_id: sid,
        tool_name: tg,
        tool_input: toToolInput(event.toolName, event.params, base),
        cwd: callCwd(event.toolName, event.params, base),
      });
      if (!resp) return {};

      // Deny: block the tool call with a reason (e.g. confirmed re-read).
      if (resp["decision"] === "block") {
        return { block: true, blockReason: resp["reason"] || "blocked by token-goat" };
      }

      // Rewrite: token-goat returns its own snake_case tool_input keys, which
      // are already OpenClaw's native param shape (see module header) -- no
      // reverse-mapping needed, just merge over the original params.
      const hso = resp["hookSpecificOutput"];
      const updated = hso ? hso["updatedInput"] : undefined;
      if (updated) {
        return { params: { ...(event.params || {}), ...updated } };
      }

      // Image shrink has no context channel here -- translate it into a rewritten path pointing at a materialized shrunk copy instead, via the same params-rewrite channel the updatedInput merge above already relies on. OpenClaw's read tool takes the path under "path" (see the parameter-shapes note above), and the rest of the original params are preserved.
      if (tg === "Read") {
        const shrunkPath = materializeShrunkImage(extractContext(resp));
        if (shrunkPath) return { params: { ...(event.params || {}), path: shrunkPath } };
      }

      return {};
    });

    api.on("after_tool_call", async (event, ctx) => {
      const tg = TOOL_TO_TG[event.toolName];
      if (!tg) return;
      const sid = (ctx && (ctx.sessionId || ctx.sessionKey)) || sessionId;
      // event.result's shape is unverified against a live OpenClaw instance
      // (see module header) -- token-goat's post_tool_use handlers already
      // accept tool_response as either a raw string or an object keyed by
      // output/content/text/body, so forward it as-is when it's already an
      // object, or wrap a bare string/other value as { output } so those
      // handlers can find it either way, mirroring opencode.ts's and
      // pi.ts's tool_response: { output } shape.
      const toolResponse =
        event.result && typeof event.result === "object" ? event.result : { output: event.result };
      const callId = event.toolCallId || (ctx && ctx.toolCallId);
      const derived = callId ? patchPaths.get(callId) : undefined;
      if (callId) patchPaths.delete(callId);
      const base = workspaceFor(api, ctx);
      const toolInput = toToolInput(event.toolName, event.params, base, derived);
      // The exit code a shell tool reports in result.details (field names unverified against a live OpenClaw: exitCode, else exit_code), and whether OpenClaw itself marked the call failed (event.error).
      const details = toolResponse.details && typeof toolResponse.details === "object" ? toolResponse.details : {};
      const reported = typeof details.exitCode === "number" ? details.exitCode : typeof details.exit_code === "number" ? details.exit_code : undefined;
      const failed = Boolean(event.error) || (reported !== undefined && reported !== 0);
      if (tg === "Bash") {
        const exitCode = reported !== undefined ? reported : event.error ? 1 : undefined;
        await callHook("post_tool_use", { session_id: sid, tool_name: tg, tool_input: toolInput, cwd: callCwd(event.toolName, event.params, base), tool_response: exitCode === undefined ? toolResponse : { ...toolResponse, exit_code: exitCode } });
        return;
      }
      if (failed) {
        await callHook("post_tool_use_failure", { session_id: sid, tool_name: tg, tool_input: toolInput, cwd: base, error: typeof event.error === "string" && event.error ? event.error : "tool failed", tool_response: toolResponse });
        return;
      }
      await callHook("post_tool_use", {
        session_id: sid,
        tool_name: tg,
        tool_input: toolInput,
        cwd: base,
        tool_response: toolResponse,
      });
    });

    // Observation-only: no manifest-reinjection channel exists here (see
    // module header). This keeps token-goat's own session bookkeeping in
    // sync with real compaction events.
    api.on("before_compaction", async (event, ctx) => {
      const sid = (ctx && (ctx.sessionId || ctx.sessionKey)) || sessionId;
      await callHook("pre_compact", { session_id: sid, trigger: "auto", cwd: workspaceFor(api, ctx) });
    });
  },
});
`
