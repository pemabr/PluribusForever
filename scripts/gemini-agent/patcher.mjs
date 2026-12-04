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

function normalizeLineForFlexibleMatch(line) {
  return String(line ?? "")
    .replace(/\r$/, "")
    .replace(/^[\t ]+/, "")
    .replace(/[\t ]+$/, "");
}

function stripSyntheticContextMarkers(text) {
  return String(text ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter(
      (line) =>
        !/^\s*--\s*\[VERBATIM LINES \d+-\d+ of \d+\]\s*--\s*$/.test(line) &&
        !/^\s*--\s*\[TRUNCATED FOR TOKEN BUDGET[^\]]*\]\s*--\s*$/.test(line)
    )
    .join("\n");
}

/**
 * Safe fallback when exact `indexOf(search)` misses solely because Lua files use tabs
 * while the model emitted spaces (or trailing spaces/CRLF/outer blank lines differed).
 * ONLY succeeds when there is a single unambiguous match in the file.
 */
function findUniqueFlexibleSpan(content, search) {
  let searchLines = String(search ?? "").replace(/\r\n/g, "\n").split("\n");
  // Trim spurious leading/trailing empty lines only if search has >= 2 non-empty lines
  const nonEmptyCount = searchLines.filter((l) => l.trim().length > 0).length;
  if (nonEmptyCount >= 2) {
    while (searchLines.length > 0 && searchLines[0].trim() === "") searchLines.shift();
    while (searchLines.length > 0 && searchLines[searchLines.length - 1].trim() === "") searchLines.pop();
  }
  const normSearch = searchLines.map(normalizeLineForFlexibleMatch);
  if (normSearch.length === 0 || normSearch.every((l) => l === "")) return { kind: "not_found" };

  // Build line start/end offsets in `content`
  const lineOffsets = [];
  let pos = 0;
  const rawLines = content.split("\n");
  for (let i = 0; i < rawLines.length; i++) {
    const start = pos;
    const end = pos + rawLines[i].length;
    lineOffsets.push({ start, end, norm: normalizeLineForFlexibleMatch(rawLines[i]) });
    pos = end + 1; // +1 for '\n'
  }

  const m = normSearch.length;
  if (m > lineOffsets.length) return { kind: "not_found" };

  const matches = [];
  for (let i = 0; i <= lineOffsets.length - m; i++) {
    let ok = true;
    for (let j = 0; j < m; j++) {
      if (lineOffsets[i + j].norm !== normSearch[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matches.push({
        start: lineOffsets[i].start,
        end: lineOffsets[i + m - 1].end,
      });
      if (matches.length > 1) return { kind: "multiple" };
    }
  }

  if (matches.length === 1) {
    return { kind: "unique", start: matches[0].start, end: matches[0].end };
  }
  return { kind: "not_found" };
}

function buildSearchMismatchHint(content, search) {
  const searchLines = String(search ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map(normalizeLineForFlexibleMatch)
    .filter((l) => l.length >= 10);
  if (searchLines.length === 0) return "";

  const fileLines = content.split("\n").map(normalizeLineForFlexibleMatch);
  const anchor = searchLines[0];
  const hitLines = [];
  for (let i = 0; i < fileLines.length; i++) {
    if (fileLines[i] === anchor || (anchor.length >= 18 && fileLines[i].includes(anchor))) {
      hitLines.push(i + 1);
      if (hitLines.length >= 3) break;
    }
  }
  if (hitLines.length > 0) {
    return ` (Hint: search line 1 matched near L${hitLines.join("/L")}, but subsequent lines differed — copy the exact verbatim lines from the file.)`;
  }
  return "";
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

      const rawMode = String(edit?.mode || "replace").trim().toLowerCase();
      const rawSearch = String(edit?.search ?? edit?.oldText ?? edit?.find ?? "");
      const rawReplace = String(edit?.replace ?? edit?.newText ?? edit?.replacement ?? "");
      const rawContent = typeof edit?.content === "string" ? edit.content : "";

      // Skip pure no-op placeholder edits (e.g., model listed an untouched file with empty search/replace/content)
      if (rawMode === "replace" && !rawSearch.trim() && !rawReplace.trim() && !rawContent.trim()) {
        continue;
      }

      const isExplicitCreateOrOverwrite =
        rawMode === "create" || rawMode === "overwrite" || rawMode === "write";
      const isImplicitFullContent =
        rawMode === "replace" && !rawSearch.trim() && !rawReplace.trim() && rawContent.trim().length > 0;

      if (isExplicitCreateOrOverwrite || isImplicitFullContent) {
        if (rawContent.trim().length === 0) {
          errors.push(`Edit #${idx + 1} (${rel}): ${rawMode} mode requires non-empty content.`);
          break;
        }
        const exists = fs.existsSync(full);
        const existingContent = exists ? fs.readFileSync(full, "utf8") : null;
        // Guard against a model accidentally overwriting a large existing file with a short snippet when mode was 'replace'
        if (
          isImplicitFullContent &&
          existingContent !== null &&
          existingContent.length > 200 &&
          rawContent.length < Math.floor(existingContent.length * 0.4)
        ) {
          errors.push(
            `Edit #${idx + 1} (${rel}): search block is empty and 'content' looks like a partial snippet rather than the full file. In 'replace' mode, copy 2-5 existing verbatim lines into 'search' as an anchor and put the updated lines in 'replace'.`
          );
          break;
        }
        if (!backups.has(full)) {
          backups.set(full, existingContent);
        }
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, rawContent, "utf8");
        changedRelSet.add(rel);
      } else if (rawMode === "append") {
        if (!fs.existsSync(full)) {
          errors.push(`Edit #${idx + 1} (${rel}): target file does not exist.`);
          break;
        }
        const toAppend = rawReplace || rawContent;
        if (!toAppend.trim()) {
          continue;
        }
        const current = fs.readFileSync(full, "utf8");
        if (!backups.has(full)) {
          backups.set(full, current);
        }
        const sep = current.endsWith("\n") ? "\n" : "\n\n";
        fs.writeFileSync(full, current + sep + toAppend + (toAppend.endsWith("\n") ? "" : "\n"), "utf8");
        changedRelSet.add(rel);
      } else {
        if (!fs.existsSync(full)) {
          errors.push(`Edit #${idx + 1} (${rel}): target file does not exist.`);
          break;
        }
        const search = stripSyntheticContextMarkers(rawSearch);
        const replacement = stripSyntheticContextMarkers(rawReplace);
        if (!search.trim()) {
          errors.push(
            `Edit #${idx + 1} (${rel}): search block is empty. In 'replace' mode, copy 2-5 existing verbatim lines from ${rel} into 'search' as an anchor and include those anchor lines plus your new code in 'replace' (or omit untouched files from 'edits').`
          );
          break;
        }
        const current = fs.readFileSync(full, "utf8");
        if (!backups.has(full)) {
          backups.set(full, current);
        }
        const firstIdx = current.indexOf(search);
        let updated = null;
        if (firstIdx !== -1) {
          const secondIdx = current.indexOf(search, firstIdx + 1);
          if (secondIdx !== -1) {
            errors.push(`Edit #${idx + 1} (${rel}): search block matched multiple locations; include more surrounding context.`);
            break;
          }
          updated = current.slice(0, firstIdx) + replacement + current.slice(firstIdx + search.length);
        } else {
          const flex = findUniqueFlexibleSpan(current, search);
          if (flex.kind === "unique") {
            updated = current.slice(0, flex.start) + replacement + current.slice(flex.end);
          } else if (flex.kind === "multiple") {
            errors.push(`Edit #${idx + 1} (${rel}): search block matched multiple locations (whitespace-normalized); include more surrounding context.`);
            break;
          } else {
            const hint = buildSearchMismatchHint(current, search);
            errors.push(`Edit #${idx + 1} (${rel}): exact search block not found in file.${hint}`);
            break;
          }
        }
        fs.writeFileSync(full, updated, "utf8");
        changedRelSet.add(rel);
      }
    }

    if (errors.length === 0 && changedRelSet.size === 0) {
      errors.push("No effective edits provided by model (all edit entries were empty).");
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
