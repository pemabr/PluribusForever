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

function stripAccidentalLineNumbers(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return String(text ?? "");
  // ONLY strip `129| ` prefixes if EVERY non-empty line carries a numeric `N|` prefix
  if (nonEmpty.every((l) => /^\s*\d+\|(?:\s|$)/.test(l))) {
    return lines.map((l) => l.replace(/^\s*\d+\|\s?/, "")).join("\n");
  }
  return lines.join("\n");
}

function stripSyntheticContextMarkers(text) {
  const cleaned = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter(
      (line) =>
        !/^\s*--\s*\[VERBATIM LINES \d+-\d+ of \d+\]\s*--\s*$/.test(line) &&
        !/^\s*--\s*\[TRUNCATED FOR TOKEN BUDGET[^\]]*\]\s*--\s*$/.test(line)
    )
    .join("\n");
  return stripAccidentalLineNumbers(cleaned);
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

/**
 * Unambiguous bookend fallback for multi-line search blocks (>= 4 non-empty lines):
 * If the model dropped/added a blank line or tweaked a comment in the middle of a search block,
 * match ONLY when BOTH the opening 2 non-empty lines AND closing 2 non-empty lines occur
 * uniquely in the file and bound a plausible span length.
 */
function findUniqueBookendSpan(content, search) {
  const rawSearchLines = String(search ?? "").replace(/\r\n/g, "\n").split("\n");
  const nonEmptyNorm = rawSearchLines
    .map(normalizeLineForFlexibleMatch)
    .filter((l) => l.length > 0);
  if (nonEmptyNorm.length < 4) return { kind: "not_found" };

  const headPair = [nonEmptyNorm[0], nonEmptyNorm[1]];
  const tailPair = [nonEmptyNorm[nonEmptyNorm.length - 2], nonEmptyNorm[nonEmptyNorm.length - 1]];
  // Ensure head and tail pairs carry enough signal (not just "end" / "}")
  if (headPair.join("").length < 14 || tailPair.join("").length < 10) {
    return { kind: "not_found" };
  }

  const rawLines = content.split("\n");
  const lineOffsets = [];
  let pos = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const start = pos;
    const end = pos + rawLines[i].length;
    lineOffsets.push({ idx: i, start, end, norm: normalizeLineForFlexibleMatch(rawLines[i]) });
    pos = end + 1;
  }

  const findPairMatches = (pair) => {
    const hits = [];
    for (let i = 0; i < lineOffsets.length; i++) {
      if (lineOffsets[i].norm !== pair[0]) continue;
      // Allow up to 1 blank line between the 2 non-empty lines in the pair
      for (let j = i + 1; j <= Math.min(lineOffsets.length - 1, i + 2); j++) {
        if (lineOffsets[j].norm === "") continue;
        if (lineOffsets[j].norm === pair[1]) {
          hits.push({ firstLine: i, lastLine: j });
        }
        break;
      }
    }
    return hits;
  };

  const headHits = findPairMatches(headPair);
  const tailHits = findPairMatches(tailPair);
  if (headHits.length !== 1 || tailHits.length !== 1) return { kind: "not_found" };

  const startLine = headHits[0].firstLine;
  const endLine = tailHits[0].lastLine;
  if (endLine <= headHits[0].lastLine) return { kind: "not_found" };

  const actualLines = endLine - startLine + 1;
  const expectedLines = rawSearchLines.length;
  const maxLines = Math.max(expectedLines + 15, Math.ceil(expectedLines * 1.45));
  const minLines = Math.max(4, Math.floor(expectedLines * 0.55));
  if (actualLines < minLines || actualLines > maxLines) {
    return { kind: "not_found" };
  }

  return {
    kind: "unique",
    start: lineOffsets[startLine].start,
    end: lineOffsets[endLine].end,
  };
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
    return ` (Hint: search line 1 matched near L${hitLines.join("/L")}, but subsequent lines differed — use mode='replace_lines' with exact startLine/endLine from the numbered source.)`;
  }
  return " (Hint: use mode='replace_lines' with exact startLine/endLine from the numbered source.)";
}

function parseLineNumber(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 0 ? raw : null;
  }
  const cleaned = String(raw).trim().replace(/^[lL]/, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) ? n : null;
}

function applyLineRangeReplacement(current, startLine, endLine, replacement, rel, editNum) {
  const hadCRLF = current.includes("\r\n");
  const hadTrailingNewline = current.endsWith("\n");
  const normalized = current.replace(/\r\n/g, "\n");
  const fileLines = hadTrailingNewline ? normalized.slice(0, -1).split("\n") : normalized.split("\n");

  const isPureInsert = Number.isInteger(startLine) && Number.isInteger(endLine) && startLine >= 1 && endLine === startLine - 1;
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || (!isPureInsert && endLine < startLine)) {
    return {
      ok: false,
      error: `Edit #${editNum} (${rel}): replace_lines requires valid 1-based integers startLine <= endLine (got startLine=${startLine}, endLine=${endLine}).`,
    };
  }
  if ((isPureInsert && startLine > fileLines.length + 1) || (!isPureInsert && endLine > fileLines.length)) {
    return {
      ok: false,
      error: `Edit #${editNum} (${rel}): line range ${startLine}..${endLine} exceeds file length (${fileLines.length} lines).`,
    };
  }

  const spanLen = isPureInsert ? 0 : endLine - startLine + 1;
  if (fileLines.length >= 100 && spanLen > fileLines.length * 0.7 && replacement.trim().length < 20) {
    return {
      ok: false,
      error: `Edit #${editNum} (${rel}): refused deleting ${spanLen}/${fileLines.length} lines with an empty/stub replacement.`,
    };
  }

  const repNorm = replacement.replace(/\r\n/g, "\n");
  const repLines = repNorm === "" ? [] : repNorm.endsWith("\n") ? repNorm.slice(0, -1).split("\n") : repNorm.split("\n");

  const nextLines = [
    ...fileLines.slice(0, startLine - 1),
    ...repLines,
    ...fileLines.slice(endLine),
  ];

  let joined = nextLines.join("\n");
  if (hadTrailingNewline || repNorm.endsWith("\n")) {
    joined += "\n";
  }
  if (hadCRLF) {
    joined = joined.replace(/\n/g, "\r\n");
  }
  return { ok: true, content: joined };
}

/**
 * Atomically apply a list of edits returned by Gemini:
 * Each edit: { path, mode: "replace_lines" | "replace" | "create" | "append", startLine?, endLine?, search?, replace?, content? }
 * - Multiple `replace_lines` edits on the same file are validated for non-overlap and applied bottom-up
 *   so line numbers from the original file NEVER shift during the batch!
 * - Rolls back ALL files if any single edit fails or targets a disallowed path.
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
    // Pre-classify edits so `replace_lines` edits on each file can be validated for non-overlap
    // and executed bottom-up (descending startLine) BEFORE other edits!
    const lineEditsByFile = new Map(); // rel -> [{ idx, full, startLine, endLine, replace, search }]
    const otherEdits = [];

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
      const parsedStart = parseLineNumber(edit?.startLine ?? edit?.start_line ?? edit?.start ?? edit?.line);
      const parsedEnd = parseLineNumber(edit?.endLine ?? edit?.end_line ?? edit?.end);
      const startLine = parsedStart !== null && parsedStart > 0 ? parsedStart : null;
      // Single-line edit convenience: if startLine is provided without endLine, replace that single line
      const endLine =
        parsedEnd !== null && (parsedEnd > 0 || (startLine === 1 && parsedEnd === 0))
          ? parsedEnd
          : startLine !== null
          ? startLine
          : null;
      const rawSearch = String(edit?.search ?? edit?.oldText ?? edit?.find ?? "");
      const rawReplace = String(edit?.replace ?? edit?.newText ?? edit?.replacement ?? "");
      const rawContent = typeof edit?.content === "string" ? edit.content : "";

      const wantsLineMode = rawMode === "replace_lines" || rawMode === "lines";
      const hasValidLineRange =
        startLine !== null && endLine !== null && (endLine >= startLine || endLine === startLine - 1);

      // Skip pure no-op placeholder edits ONLY when no valid line deletion range is supplied
      // (replace_lines with startLine <= endLine and replace="" is a valid line deletion).
      const isValidLineDeletion =
        hasValidLineRange && endLine >= startLine && (wantsLineMode || rawMode === "replace");
      if (
        (rawMode === "replace" || wantsLineMode) &&
        !isValidLineDeletion &&
        !rawSearch.trim() &&
        !rawReplace.trim() &&
        !rawContent.trim()
      ) {
        continue;
      }

      // If model said replace_lines with omitted/0 line numbers but DID supply non-empty `search`, fall back cleanly to search/replace!
      const isLineMode =
        (wantsLineMode && (hasValidLineRange || !rawSearch.trim())) ||
        (rawMode === "replace" && !rawSearch.trim() && hasValidLineRange);

      if (isLineMode) {
        if (!hasValidLineRange) {
          errors.push(
            `Edit #${idx + 1} (${rel}): replace_lines requires valid 1-based integers startLine <= endLine (got startLine=${JSON.stringify(edit?.startLine)}, endLine=${JSON.stringify(edit?.endLine)}).`
          );
          break;
        }
        if (!lineEditsByFile.has(rel)) lineEditsByFile.set(rel, []);
        lineEditsByFile.get(rel).push({
          idx,
          rel,
          full,
          startLine,
          endLine,
          replace: stripSyntheticContextMarkers(rawReplace || rawContent),
          search: stripSyntheticContextMarkers(rawSearch),
        });
      } else {
        otherEdits.push({
          idx,
          edit,
          rel,
          full,
          rawMode: wantsLineMode ? "replace" : rawMode,
          startLine: hasValidLineRange ? startLine : null,
          endLine: hasValidLineRange ? endLine : null,
          rawSearch,
          rawReplace,
          rawContent,
        });
      }
    }

    // 1. Apply all `replace_lines` edits per file in DESCENDING startLine order (after checking non-overlap)
    if (errors.length === 0) {
      for (const [rel, fileLineEdits] of lineEditsByFile.entries()) {
        const full = fileLineEdits[0].full;
        if (!fs.existsSync(full)) {
          errors.push(`Edit #${fileLineEdits[0].idx + 1} (${rel}): target file does not exist.`);
          break;
        }
        // Check overlapping ranges
        const asc = [...fileLineEdits].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
        for (let k = 1; k < asc.length; k++) {
          if (asc[k].startLine <= asc[k - 1].endLine) {
            errors.push(
              `Edit #${asc[k].idx + 1} (${rel}): overlapping replace_lines ranges L${asc[k - 1].startLine}-${asc[k - 1].endLine} and L${asc[k].startLine}-${asc[k].endLine}. Merge them into one range.`
            );
            break;
          }
        }
        if (errors.length > 0) break;

        let current = fs.readFileSync(full, "utf8");
        if (!backups.has(full)) {
          backups.set(full, current);
        }

        // Apply bottom-up so earlier line numbers stay exact
        const desc = [...fileLineEdits].sort((a, b) => b.startLine - a.startLine);
        for (const item of desc) {
          const res = applyLineRangeReplacement(
            current,
            item.startLine,
            item.endLine,
            item.replace,
            rel,
            item.idx + 1
          );
          if (!res.ok) {
            errors.push(res.error);
            break;
          }
          current = res.content;
        }
        if (errors.length > 0) break;

        fs.writeFileSync(full, current, "utf8");
        changedRelSet.add(rel);
      }
    }

    // 2. Apply remaining search/replace, create, and append edits
    if (errors.length === 0) {
      for (const item of otherEdits) {
        const { idx, rel, full, rawMode, startLine, endLine, rawSearch, rawReplace, rawContent } = item;

        // Skip pure no-op placeholder edits (e.g., model listed an untouched file with empty search/replace/content)
        if (rawMode === "replace" && !rawSearch.trim() && !rawReplace.trim() && !rawContent.trim()) {
          continue;
        }

        const isExplicitCreateOrOverwrite =
          rawMode === "create" || rawMode === "overwrite" || rawMode === "write";
        const isImplicitFullContent =
          rawMode === "replace" && !rawSearch.trim() && !rawReplace.trim() && rawContent.trim().length > 0;

        if (isExplicitCreateOrOverwrite || isImplicitFullContent) {
          const cleanedContent = stripSyntheticContextMarkers(rawContent);
          if (cleanedContent.trim().length === 0) {
            errors.push(`Edit #${idx + 1} (${rel}): ${rawMode} mode requires non-empty content.`);
            break;
          }
          const exists = fs.existsSync(full);
          const existingContent = exists ? fs.readFileSync(full, "utf8") : null;
          if (
            isImplicitFullContent &&
            existingContent !== null &&
            existingContent.length > 200 &&
            cleanedContent.length < Math.floor(existingContent.length * 0.4)
          ) {
            errors.push(
              `Edit #${idx + 1} (${rel}): search block is empty and 'content' looks like a partial snippet rather than the full file. Use mode='replace_lines' with startLine/endLine or copy 2-5 existing verbatim lines into 'search'.`
            );
            break;
          }
          if (!backups.has(full)) {
            backups.set(full, existingContent);
          }
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, cleanedContent, "utf8");
          changedRelSet.add(rel);
        } else if (rawMode === "append") {
          if (!fs.existsSync(full)) {
            errors.push(`Edit #${idx + 1} (${rel}): target file does not exist.`);
            break;
          }
          const toAppend = stripSyntheticContextMarkers(rawReplace || rawContent);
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
              `Edit #${idx + 1} (${rel}): search block is empty. Use mode='replace_lines' with startLine/endLine, or copy 2-5 existing verbatim lines from ${rel} into 'search' as an anchor.`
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
              if (startLine !== null && endLine !== null) {
                const res = applyLineRangeReplacement(current, startLine, endLine, replacement, rel, idx + 1);
                if (res.ok) {
                  updated = res.content;
                } else {
                  errors.push(res.error);
                  break;
                }
              } else {
                errors.push(`Edit #${idx + 1} (${rel}): search block matched multiple locations; include more surrounding context or use mode='replace_lines' with startLine/endLine.`);
                break;
              }
            } else {
              updated = current.slice(0, firstIdx) + replacement + current.slice(firstIdx + search.length);
            }
          } else {
            const flex = findUniqueFlexibleSpan(current, search);
            if (flex.kind === "unique") {
              updated = current.slice(0, flex.start) + replacement + current.slice(flex.end);
            } else if (flex.kind === "multiple") {
              if (startLine !== null && endLine !== null) {
                const res = applyLineRangeReplacement(current, startLine, endLine, replacement, rel, idx + 1);
                if (res.ok) {
                  updated = res.content;
                } else {
                  errors.push(res.error);
                  break;
                }
              } else {
                errors.push(`Edit #${idx + 1} (${rel}): search block matched multiple locations (whitespace-normalized); include more surrounding context or use mode='replace_lines' with startLine/endLine.`);
                break;
              }
            } else {
              const bookend = findUniqueBookendSpan(current, search);
              if (bookend.kind === "unique") {
                updated = current.slice(0, bookend.start) + replacement + current.slice(bookend.end);
              } else if (startLine !== null && endLine !== null) {
                const res = applyLineRangeReplacement(current, startLine, endLine, replacement, rel, idx + 1);
                if (res.ok) {
                  updated = res.content;
                } else {
                  errors.push(res.error);
                  break;
                }
              } else {
                const hint = buildSearchMismatchHint(current, search);
                errors.push(`Edit #${idx + 1} (${rel}): exact search block not found in file.${hint}`);
                break;
              }
            }
          }
          fs.writeFileSync(full, updated, "utf8");
          changedRelSet.add(rel);
        }
      }
    }

    if (errors.length === 0 && changedRelSet.size === 0) {
      errors.push(
        "No effective edits provided by model (all edit entries were empty). Populate startLine/endLine + replace (mode='replace_lines') or search + replace (mode='replace'), or set cannotSolveReason with edits: [] if unsolvable."
      );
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
