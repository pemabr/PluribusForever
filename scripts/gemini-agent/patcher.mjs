import fs from "node:fs";
import path from "node:path";
import { ADDON_DIRS } from "./lua-validator.mjs";

const EDITABLE_ADDON_DIRS = ADDON_DIRS.filter((d) => d !== "PluribusDB");
const ALLOWED_ROOT_PREFIXES = [...EDITABLE_ADDON_DIRS.map((d) => `${d}/`), "tools/"];

// Generated data files built locally from WoW game files on the maintainer's PC (pushed via `new_db` branch)
const PROTECTED_GENERATED_PATHS = new Set([
  "PluribusNavigation/Data/ExtractedNavMesh.lua",
]);

/**
 * Security sandbox: ONLY allow edits inside non-DB Pluribus* addon directories or tools/ Python generators.
 * Strictly blocks PluribusDB/ (generated locally on PC), ExtractedNavMesh.lua, path traversal, workflows, agent scripts, and secrets.
 */
export function isAllowedEditPath(relPath) {
  if (!relPath || typeof relPath !== "string") return false;
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (normalized.includes("..") || normalized.includes("\0")) return false;
  if (normalized.startsWith(".github/") || normalized.startsWith("scripts/")) return false;
  if (normalized.startsWith("PluribusDB/") || normalized === "PluribusDB") return false;
  if (PROTECTED_GENERATED_PATHS.has(normalized)) return false;
  if (normalized.endsWith(".env") || normalized.includes("/.env")) return false;
  return ALLOWED_ROOT_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/**
 * Atomically apply a list of edits returned by Gemini:
 * Each edit: { path, mode: "replace" | "create", search?, replace?, content? }
 * Rolls back ALL files if any single edit fails or targets a disallowed path.
 */
export function applyEditsAtomically(repoRoot, edits = []) {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, changedFiles: [], errors: ["No edits provided by model."] };
  }
  if (edits.length > 25) {
    return { ok: false, changedFiles: [], errors: ["Safety guard: refused > 25 edits in a single issue patch."] };
  }

  // Backup originals before mutating disk
  const backups = new Map(); // fullPath -> string | null (null means newly created)
  const changedRelSet = new Set();
  const errors = [];

  const rollback = () => {
    for (const [fullPath, original] of backups.entries()) {
      try {
        if (original === null) {
          if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
        } else {
          fs.writeFileSync(fullPath, original, "utf8");
        }
      } catch {
        // Best-effort rollback
      }
    }
  };

  try {
    for (let idx = 0; idx < edits.length; idx++) {
      const edit = edits[idx];
      const rel = String(edit?.path || "").replace(/\\/g, "/").replace(/^\/+/, "");
      if (!isAllowedEditPath(rel)) {
        errors.push(`Edit #${idx + 1}: path '${rel}' is outside allowed Pluribus addon directories.`);
        break;
      }

      const full = path.resolve(repoRoot, rel);
      const resolvedRoot = path.resolve(repoRoot);
      if (!full.startsWith(resolvedRoot + path.sep)) {
        errors.push(`Edit #${idx + 1}: path traversal detected for '${rel}'.`);
        break;
      }

      const mode = edit.mode === "create" ? "create" : "replace";

      if (mode === "create") {
        if (typeof edit.content !== "string" || edit.content.trim().length === 0) {
          errors.push(`Edit #${idx + 1} (${rel}): create mode requires non-empty content.`);
          break;
        }
        if (!backups.has(full)) {
          backups.set(full, fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null);
        }
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, edit.content, "utf8");
        changedRelSet.add(rel);
      } else {
        if (!fs.existsSync(full)) {
          errors.push(`Edit #${idx + 1} (${rel}): target file does not exist.`);
          break;
        }
        const search = String(edit.search ?? "");
        const replacement = String(edit.replace ?? "");
        if (!search) {
          errors.push(`Edit #${idx + 1} (${rel}): search block is empty.`);
          break;
        }
        const current = fs.readFileSync(full, "utf8");
        if (!backups.has(full)) {
          backups.set(full, current);
        }
        const firstIdx = current.indexOf(search);
        if (firstIdx === -1) {
          errors.push(`Edit #${idx + 1} (${rel}): exact search block not found in file.`);
          break;
        }
        const secondIdx = current.indexOf(search, firstIdx + 1);
        if (secondIdx !== -1) {
          errors.push(`Edit #${idx + 1} (${rel}): search block matched multiple locations; include more surrounding context.`);
          break;
        }
        const updated = current.slice(0, firstIdx) + replacement + current.slice(firstIdx + search.length);
        fs.writeFileSync(full, updated, "utf8");
        changedRelSet.add(rel);
      }
    }
  } catch (err) {
    errors.push(`Unexpected patcher error: ${err.message}`);
  }

  if (errors.length > 0) {
    rollback();
    return { ok: false, changedFiles: [], errors, rollback };
  }

  return {
    ok: true,
    changedFiles: [...changedRelSet],
    errors: [],
    rollback,
  };
}
