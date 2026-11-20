import { quotedArg, quotedArgs } from "./hint_suggestion_guard.js";
import type { HintCategory } from "./hint_stats.js";
import { setHintTrigger } from "./session.js";

export interface HintItem {
  text: string;
  hint_priority: number;
}

export const HINT_PRIORITY_MEDIUM = 3;

export interface ShowHintOnceOptions {
  /** Namespace of the hint; keeps two hint kinds with the same key apart. */
  category: HintCategory;
  /** The thing the hint points at, e.g. a file path. */
  key: string;
  /** State the hint describes, hashed before storing; a changed trigger shows the hint again, including a return to an earlier one. */
  trigger: string;
}

/** True when the (category, key) hint has not been shown or its stored trigger differs; the latest trigger is kept inside one hintsShown entry, so the persisted shape is unchanged. */
export function showHintOnce(options: ShowHintOnceOptions): boolean {
  return setHintTrigger(JSON.stringify([options.category, options.key]), options.trigger);
}

/** `shown` is the display-safe path the suggested commands must name; the basename test still runs on `file_path`. */
export function buildPackageManifestHint(options: {
  file_path: string;
  shown: string;
}): HintItem | null {
  try {
    const fname = _sanitizeHintPath(options.file_path.split(/[/\\]/).pop() ?? "");
    const basenameLower = fname.toLowerCase();

    if (basenameLower === "package.json") {
      const text = `\`${fname}\` is a package manifest. Run \`token-goat json-query ${quotedArgs(options.shown, "dependencies").join(" ")}\` or \`token-goat json-query ${quotedArgs(options.shown, "devDependencies").join(" ")}\` for focused reads, or \`token-goat json-outline ${quotedArg(options.shown)}\` for every top-level key.`;
      return {
        text,
        hint_priority: HINT_PRIORITY_MEDIUM,
      };
    }

    return null;
  } catch {
    return null;
  }
}

function _sanitizeHintPath(path: string): string {
  if (typeof path !== "string") {
    return "???";
  }
  // eslint-disable-next-line no-control-regex
  return path.replace(/[\x00]/g, "").slice(0, 200);
}
