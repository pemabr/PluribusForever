import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fengari from "fengari";
import { runWowSimulation } from "./run_wow_sim.mjs";
import { runCurseForgeComplianceAudit } from "../curseforge-compliance/check_curseforge_compliance.mjs";

const { lua, lauxlib, lualib, to_luastring, to_jsstring } = fengari;

function runInWowEnv(luaCode) {
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  const envSrc = fs.readFileSync(path.resolve("tools/wow-simulator/wow_env.lua"), "utf8");
  assert.equal(lauxlib.luaL_loadbuffer(L, to_luastring(envSrc), null, to_luastring("@wow_env.lua")), lua.LUA_OK);
  assert.equal(lua.lua_pcall(L, 0, 0, 0), lua.LUA_OK);

  const st = lauxlib.luaL_loadbuffer(L, to_luastring(luaCode), null, to_luastring("@test_case.lua"));
  assert.equal(st, lua.LUA_OK);
  const callSt = lua.lua_pcall(L, 0, 0, 0);
  if (callSt !== lua.LUA_OK) {
    const err = to_jsstring(lua.lua_tostring(L, -1));
    lua.lua_pop(L, 1);
    return { ok: false, error: err };
  }
  lua.lua_getglobal(L, to_luastring("__TEST_OUT"));
  const out = lua.lua_isnil(L, -1) ? null : to_jsstring(lua.lua_tostring(L, -1));
  lua.lua_pop(L, 1);
  return { ok: true, out };
}

test("WoW simulator catches Combat Lockdown ADDON_ACTION_BLOCKED on SecureActionButtonTemplate", () => {
  const res = runInWowEnv(`
    local SIM = _G.__WOW_SIM
    local btn = CreateFrame("Button", "TestSecureHealBtn", UIParent, "SecureActionButtonTemplate")
    SIM:SetCombat(true)
    local ok, err = pcall(function() btn:SetAttribute("spell", "Flash of Light") end)
    local ok2, err2 = pcall(function() btn:Show() end)
    __TEST_OUT = tostring(ok) .. "|" .. tostring(ok2) .. "|" .. tostring(#SIM.combatViolations)
  `);
  assert.equal(res.ok, true);
  assert.equal(res.out, "false|false|2");
});

test("WoW simulator catches forbidden WorldMapFrame.ScrollContainer.Child mouse hooks", () => {
  const res = runInWowEnv(`
    local SIM = _G.__WOW_SIM
    WorldMapFrame.ScrollContainer.Child:HookScript("OnMouseDown", function() end)
    __TEST_OUT = tostring(SIM.hookedBlizzMapChildMouse) .. "|" .. tostring(#SIM.errors)
  `);
  assert.equal(res.ok, true);
  assert.equal(res.out, "true|1");
});

test("Full Pluribus Suite passes WoW 1.60.1 API Simulator, Combat Lockdown & Nil-Fuzz test", () => {
  const res = runWowSimulation(process.cwd(), { quiet: true });
  assert.equal(res.ok, true, `WoW simulator failures:\n${res.failures.join("\n")}`);
  assert.equal(res.metrics.loadedModules, 14);
  assert.equal(res.metrics.combatViolations.length, 0);
  assert.equal(res.metrics.errors.length, 0);
  assert.equal(res.metrics.mapChildHooked, false);
});

test("Full Pluribus Suite passes CurseForge Policy & Moderation Compliance Audit", () => {
  const res = runCurseForgeComplianceAudit(process.cwd(), { quiet: true });
  assert.equal(res.ok, true, `CurseForge compliance failures:\n${res.errors.join("\n")}`);
  assert.equal(res.errors.length, 0);
});

test("CurseForge Compliance Audit detects third-party branding, missing license, binaries & duplicate Project IDs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cf-audit-"));
  try {
    // Minimal broken fixture: missing LICENSE, Auctionator in TOC Notes, .exe in addon, duplicate IDs
    fs.mkdirSync(path.join(tmp, "PluribusCore/Core"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "PluribusCore/Core/Constants.lua"), 'PLURIBUS_SUITE_VERSION = "2.2.0"\n');
    fs.writeFileSync(
      path.join(tmp, "PluribusCore/PluribusCore.toc"),
      [
        "## Interface: 16001",
        "## Title: Pluribus Core",
        "## Notes: Auctionator-style module",
        "## Author: Test",
        "## Version: 2.2.0",
        "## X-License: GPLv3",
        "## X-Category: Utility",
        "Core\\Constants.lua",
      ].join("\n")
    );
    fs.writeFileSync(path.join(tmp, "PluribusCore/bad.exe"), "MZ");
    fs.writeFileSync(
      path.join(tmp, "curseforge-projects.json"),
      JSON.stringify({ PluribusCore: "12345", PluribusDB: "12345" })
    );

    const res = runCurseForgeComplianceAudit(tmp, { quiet: true });
    assert.equal(res.ok, false);
    const joined = res.errors.join("\n");
    assert.match(joined, /\[LICENSE\]/);
    assert.match(joined, /\[BRANDING\]/);
    assert.match(joined, /\[PACKAGING\].*bad\.exe/);
    assert.match(joined, /\[ROUTING\].*Duplicate CurseForge Project ID 12345/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
