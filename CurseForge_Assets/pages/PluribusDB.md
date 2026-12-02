<!-- CurseForge Upload Sheet: Pluribus DB — Standalone Warcraft Forever 1.60.1 Offline Database -->

## CurseForge Summary (Short Description — 165 chars)

```text
Multi-source offline Warcraft Forever 1.60.1 database: Items, Quests, NPCs, Gathering Nodes, Spells, Terrain NavMesh, Gear Rankings, Leveling Guides & DBM Abilities.
```

## CurseForge Listing Metadata

- **Project Title:** Pluribus DB — Standalone Warcraft Forever 1.60.1 Offline Database
- **Logo File:** `logos/PluribusDB.png` (512×512 PNG, transparent background)
- **Suggested Category:** Data / Libraries / Questing
- **Game Version:** Warcraft Forever 1.60.1 (`Interface: 16001`)
- **Dependencies:** Standalone Data Pack (Optional dependency for PluribusCore, Economy, Gear, Loot, Navigation, Raid & Tooltips)

---

## Project Page Text (Copy & Paste into CurseForge Description)

# Pluribus DB (Warcraft Forever 1.60.1)

**Pluribus DB** is the standalone multi-source offline reference database for the **Pluribus Addon Suite**, compiled from Warcraft Forever DB2 tables, in-game community DataDumps, and community knowledge bases — strictly filtered for **Warcraft Forever 1.60.1 (`Interface: 16001`)** so zero Season of Discovery, Burning Crusade, or non-Forever data leaks into your game.

---

## Included Data Modules

- **Items, Quests, NPCs, Objects & Spells**: Fast indexed Lua tables powering offline search, item autocompletion, quest chains, and gathering nodes.
- **Extracted Azeroth Terrain NavMesh**: Supports multi-modal cross-continent routing in `PluribusNavigation`.
- **Leveling, Class Quest & Attunement Guides**: Structured progression routes covering faction-aware leveling, spell-granting Class Quests for all 9 classes, and Dungeon/Raid Keys & Attunements.
- **Gear Simulation Rankings**: Pre-simulated gear, set-bonus, talent, and spell rankings supporting `PluribusGear` stat-weight evaluations.
- **Mob & Boss Ability Table (`DBMAbilities.lua`)**: Python-compiled dangerous dungeon and world-mob abilities powering `PluribusRaid` warnings without relying on outdated raid databases.

---

## Why Standalone?

Separating heavy static data into `PluribusDB` keeps `PluribusCore` and every functional addon ultra-lightweight, speeds up code updates, and allows independent database refreshes from multiple sources without touching addon logic.

---

## Acknowledgments & Special Thanks

Pluribus DB is compiled specifically for Warcraft Forever 1.60.1 with deep gratitude to the data pioneers of the World of Warcraft community:

- **Wowhead** (and the entire Wowhead Classic community) — thank you for maintaining an extraordinary, community-verified item, quest, NPC, spell, and object knowledge base.
- **Questie** by the *Questie Team* (*BreakBB*, *Schaka* & contributors) — thank you for demonstrating how compact, cleanly indexed offline Lua tables can deliver instant quest and NPC lookups in Classic clients.
- **AtlasLootClassic** (*Hoizame*, *Lag123*, *Okrah*) & **Guidelime** (*rickrob*) — thank you for inspiring structured offline loot and leveling-guide data packs.

Thank you to every community contributor and data archivist who helped document Azeroth's quests, items, spells, and creatures!
