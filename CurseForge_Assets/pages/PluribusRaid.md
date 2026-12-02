<!-- CurseForge Upload Sheet: Pluribus Raid — Boss & Mob Warnings (DBM), Raid Command, Cooldowns & DPS Meter -->

## CurseForge Summary (Short Description — 170 chars)

```text
Spell-driven Mob & Boss Warnings with audio alerts (/dbm), Raid Cooldowns, Loot Auction Queue & DKP/CLM, Combat Meter (/dps) & Open-World SOS for Warcraft Forever 1.60.1.
```

## CurseForge Listing Metadata

- **Project Title:** Pluribus Raid — Boss & Mob Warnings (DBM), Raid Command, Cooldowns & DPS Meter
- **Logo File:** `logos/PluribusRaid.png` (512×512 PNG, transparent background)
- **Suggested Category:** Raid / Boss Encounters / Combat
- **Game Version:** Warcraft Forever 1.60.1 (`Interface: 16001`)
- **Dependencies:** Requires: PluribusCore · Optional: PluribusDB

---

## Project Page Text (Copy & Paste into CurseForge Description)

# Pluribus Raid & Boss Mods

**Pluribus Raid** equips raid leaders and raiders with everything needed for dungeon and raid mastery on **Warcraft Forever 1.60.1** — from proactive mob & boss ability warnings to raid cooldown tracking, automated loot auction queues, combat metering, and open-world distress flares.

---

## Key Features

- **Deadly Boss & Mob Warnings (`/dbm`)**: Data-driven ability warnings and audio alerts for dangerous dungeon & open-world mob casts (interruptible heals, fears, polymorphs, deadly AoEs, enrages, dispellable curses/debuffs) generated cleanly from the Forever 1.60.1 database — plus guild-synced Pull Timers (`/dbm pull`), Break Timers (`/dbm break`), custom Raid Timers (`/dbm raidtimer`), and Range Radar (`/range`).
- **Automated Raid Loot Queue & Auction / CLM-DKP**: Looted raid items are automatically queued for distribution; out of combat, a discreet quick-open auction button appears so officers can launch auctions, track DKP/EPGP/CLM rosters, and assign loot with drag-and-drop, Shift-click item links, and player/item autocomplete.
- **Live Raid Cooldowns, Ready Check & World/Target Marker Bar**: Monitor Battle Res, Innervate, Shield Wall, Tranquility, Bloodlust/Heroism, and major utility cooldowns across the raid in real time.
- **Lightweight Combat Meter (`/dps`)**: Track real-time DPS, HPS, and encounter breakdowns in a clean, minimal window without frame drops.
- **Open-World Distress Beacon (`/sos`)**: Call nearby guildmates for backup when ambushed in PvP or facing elite world quests, complete with live zone coordinates.

---

## Slash Commands

- `/dbm pull <sec>` · `/dbm break <min>` — Start a synced Pull or Break timer
- `/dbm timer <sec> <Text>` · `/dbm raidtimer <sec> <Text>` — Start a local or raid-wide custom timer
- `/dbm test` · `/dbm clear` · `/range <yards>` — Test warnings, clear timers, or open Range Radar
- `/dps` — Toggle the Combat Meter
- `/sos` — Broadcast an Open-World Guild SOS alert

---

## Acknowledgments & Special Thanks

Pluribus Raid is written from scratch in Lua 5.1 for Warcraft Forever 1.60.1 and proudly thanks the legendary raiding addons that inspired its toolkit:

- **Deadly Boss Mods (DBM)** by *MysticalOS (Adam)* and the DBM Team — thank you for defining boss timers, pull/break bars, range radars, and life-saving encounter warnings across WoW history.
- **Method Raid Tools (MRT / Exorsus Raid Tools)** by *Shantalya*, *Method*, and *ExoJdi* — thank you for inspiring live raid cooldown trackers, ready-check inspection, and raid leadership utilities.
- **Classic Loot Manager (CLM / Core Loot Manager)** by *LantisNT* — thank you for inspiring transparent raid loot queues, auction workflows, and guild DKP/roster management.
- **Details! Damage Meter** by *Terciob (Tercio Jose)* — thank you for setting the benchmark for clean, readable combat analytics and DPS/HPS meters.

Huge thanks to *MysticalOS*, *Shantalya*, *ExoJdi*, *LantisNT*, and *Terciob* for elevating World of Warcraft raiding for everyone!
