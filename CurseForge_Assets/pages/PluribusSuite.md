<!-- CurseForge Upload Sheet: Pluribus Suite — Complete Modular Guild & Raid Ecosystem (Warcraft Forever 1.60.1) -->

## CurseForge Summary (Short Description — 169 chars)

```text
Modular guild, raid, economy, healer, loot, inventory & navigation addon suite built from scratch for Warcraft Forever 1.60.1 (Interface 16001) with P2P Guild Hive sync.
```

## CurseForge Listing Metadata

- **Project Title:** Pluribus Suite — Complete Modular Guild & Raid Ecosystem (Warcraft Forever 1.60.1)
- **Logo File:** `logos/PluribusSuite.png` (512×512 PNG, transparent background)
- **Suggested Category:** Suite / Guild / Raid / Economy / Utility
- **Game Version:** Warcraft Forever 1.60.1 (`Interface: 16001`)
- **Dependencies:** Includes PluribusCore (required) + 10 independent toggleable sub-addons

---

## Project Page Text (Copy & Paste into CurseForge Description)

# Pluribus Suite — Warcraft Forever 1.60.1

**Pluribus Suite** is a modular, zero-taint World of Warcraft addon ecosystem crafted specifically for **Warcraft Forever 1.60.1 (`Interface: 16001`, Lua 5.1)**. Built around a lightweight Peer-to-Peer **Guild HiveMind** synchronization layer, it unifies guild management, raiding, boss mods, healing, economy, German-style guild taxes (*Finanzamt*), gear scoring, loot tables, unified bags, and Azeroth pathfinding into **11 clean, independently toggleable addons**.

> **Only `PluribusCore` is required.** Every other module can be enabled or disabled independently in WoW's AddOn menu — or installed à la carte from its individual CurseForge page.

---

## Included Addons in the Suite

| Addon | Focus | Key Features |
| :--- | :--- | :--- |
| **PluribusCore** *(Required)* | Core Hub & HiveMind | Shared P2P guild sync, unified UI framework, Settings Panel, Shortcut Cheat Sheet, Error Logger, Guild `@Mentions`, Leveling & Farming Guides, Native Guild Side Tabs |
| **PluribusEconomy** | Economy, AH & Finanzamt | Fast Auction House scanner & shopping lists, Guild Crafting & To-Do Planner (`/todo`), and **Finanzamt** German-style Guild Taxes (`/finanzamt`, `/tax`) |
| **PluribusGear** | Gear Scoring & XP Bar | Stat-weight gear upgrade advisor, bag upgrade arrows, floating Loot Tracker (`/loottracker`), and customizable XP Bar (`/xpbar`) |
| **PluribusGuild** | Guild Roster & LFG | Guild Roster Manager (`/grm`: alt linking, join/leave chronicle, inactivity, events) & Smart Guild LFG Board |
| **PluribusHealer** | Healing & Dispelling | Click-cast Raid Frames (`/healbot`), 1-click Decursive Micro Unit Frames (`/decursive`), and Line-of-Sight alerts |
| **PluribusInventory** | Bags, Mail & Provisions | Unified Bags & Alt Bank Viewer (`/bags`), Guild Mail (`/mail`), smart Food/Drink bar (`/connoisseur`), and Auto Restocker (`/restocker`) |
| **PluribusLoot** | Loot Tables & Codex | Dungeon/Raid/PvP/Crafting Loot Vault (`/atlasloot`), Attunement & Key Tracker, Dungeon Journal & Instance Atlas (`/codex`) |
| **PluribusNavigation** | Pathfinder & Guides | Multi-modal Azeroth Pathfinder, 3D Terrain Mesh, Compass HUD (`/nav`, `/way`), Dynamic Quest/To-Do Routes & Wayfinder Guides (`/forever`) |
| **PluribusRaid** | Raid, Boss Mods & DPS | Mob/Boss Warnings & Pull/Break Timers (`/dbm`), Raid Cooldowns, Ready Check & Marker Bar, Loot Queue/Auctions & DKP/CLM, Combat Meter (`/dps`), Open-World SOS (`/sos`) |
| **PluribusTooltips** | Tooltip Enrichment | Entity IDs (`/idtip`), AH pricing, Alt Bag counts, Gear upgrade % deltas, Loot drop sources & Quest-NPC tracking |
| **PluribusDB** | Offline 1.60.1 Database | Strictly filtered Warcraft Forever 1.60.1 offline database (Items, Quests, NPCs, Gathering Nodes, Spells, Terrain NavMesh, Gear Rankings, Guides & DBM Abilities) |

---

## Highlights & Design Principles

- **Native Warcraft Forever 1.60.1 Support**: Built for Lua 5.1 and `Interface: 16001`, strictly avoiding blocked/tainted Blizzard APIs and protected combat lockdown mutations.
- **Peer-to-Peer Guild HiveMind**: Automatically shares AH market snapshots, guild professions, alts, calendar events, tax ledgers, raid assignments, and crafting requests across guild members via throttled `SendAddonMessage` bursts.
- **Full German & English Localization**: Automatically adapts to `deDE` and `enUS`/`enGB` clients.
- **Clean, Uncluttered UI**: Central configuration lives exclusively in the Settings Panel, with dedicated Minimap buttons, a built-in **Shortcuts Cheat Sheet**, drag-and-drop / item-link / player-name autocompletion across inputs, and lightweight slash commands.

---

## Quick Installation

1. Download the Pluribus Suite ZIP archive.
2. Extract all `Pluribus*` folders (`PluribusCore`, `PluribusEconomy`, `PluribusDB`, etc.) directly into your `Warcraft Forever/Interface/AddOns/` directory. *(Do not copy `CurseForge_Assets/` or `tools/` into `Interface/AddOns/`.)*
3. Log in and type `/pluribus` (or click the **Pluribus Orb** minimap button) to open the hub.

---

## Acknowledgments & Special Thanks

The Pluribus Suite is an original, from-scratch Lua 5.1 implementation tailored for Warcraft Forever 1.60.1, deeply inspired by the pioneering work of legendary World of Warcraft addon creators and open-source communities. Our sincere thanks go to:

- **Auctionator & Baganator** — *plusmouse*, *borjamacare*, and *flow0284*
- **Finanzamt – Guild Taxes, German Style** — the *Finanzamt* CurseForge project & author
- **TradeSkillMaster (TSM)** — the *TSM Team* (*Gumdrops*, *Resike*, *h3ggers*, *SigSigTSM*)
- **Sharpie's Gear Judge** — *Supersharpie*
- **Pawn** — *TravisSpomer (Vger)*
- **Guild Roster Manager (GRM)** — *codingasahobby*
- **LFG Group Bulletin Board** — *Vysci*
- **HealBot Continued** — *StrifeCUK* (and original creators *Holgaards* & *Zebra*)
- **Decursive** — *Archarodim*
- **Bagnon / BagBrother** — *jaliborc* and *Tuller*
- **Connoisseur** — *gogo1951*
- **Auto Restocker / Restocker Classic** — *ChiliFajita*, *rainfordays*, and *kvakvs*
- **Postal** — *Ammo*, *Rabbit*, *Grennon*, *Mikk*, *oscarucb*, *Jonny*, *Xinhuan*, and *paradosi*
- **AtlasLootClassic** — *Hoizame*, *Lag123*, and *Okrah*
- **Atlas** — *Daniel Gilbert*, *arithmandar*, *loglow_*, *Lothaer*, and *Otari*
- **Attune** — *CixiDelmont*
- **TomTom & HereBeDragons** — *jnwhiteh* and *Nevcairiel*
- **Guidelime** — *rickrob (Borick)*
- **Questie** — the *Questie Team* (*BreakBB*, *Schaka*, and open-source contributors)
- **Deadly Boss Mods (DBM)** — *MysticalOS (Adam)* and the DBM Team
- **Method Raid Tools (MRT / Exorsus Raid Tools)** — *Shantalya*, *Method*, and *ExoJdi*
- **Classic Loot Manager (CLM)** — *LantisNT*
- **Details! Damage Meter** — *Terciob (Tercio Jose)*
- **idTip** — *silv3rwind* and *chrisdottech* (*idTip Community Fork*)
- **BugSack & BugGrabber** — *Funkeh (funkydude)*
- **Titan Panel** — *HonorGoG* and contributors
- **Wowhead** — for the invaluable Classic & Forever community database reference

Thank you to all of these authors and communities for shaping decades of World of Warcraft quality-of-life!
