<!-- CurseForge Upload Sheet: Pluribus Core — Guild HiveMind Framework & Unified Hub -->

## CurseForge Summary (Short Description — 161 chars)

```text
Required core library & hub for the Pluribus Suite (Warcraft Forever 1.60.1): P2P Guild HiveMind sync, UI framework, Settings Panel, @Mentions & Leveling Guides.
```

## CurseForge Listing Metadata

- **Project Title:** Pluribus Core — Guild HiveMind Framework & Unified Hub
- **Logo File:** `logos/PluribusCore.png` (512×512 PNG, transparent background)
- **Suggested Category:** Libraries / Utility / Guild
- **Game Version:** Warcraft Forever 1.60.1 (`Interface: 16001`)
- **Dependencies:** Required by all Pluribus sub-addons · Optional: PluribusDB

---

## Project Page Text (Copy & Paste into CurseForge Description)

# Pluribus Core

**Pluribus Core** is the required foundation of the **Pluribus Addon Suite** for **Warcraft Forever 1.60.1 (`Interface: 16001`)**. It provides the shared Peer-to-Peer **Guild HiveMind** networking bus, a unified taint-free UI framework, centralized configuration, error diagnostics, smart Guild `@Mentions`, and distributed Leveling, Dungeon Attunement & Class Quest Guides.

---

## Key Features

- **Guild HiveMind P2P Communication**: Rate-limited, queue-managed `SendAddonMessage` synchronization that shares guild data seamlessly across online guildmates without chat spam or disconnects.
- **Unified Hub & Native Guild Side Tabs**: Access all installed Pluribus modules from one clean dashboard (`/pluribus`, `/hive`), via customizable Minimap buttons, or through non-intrusive tabs attached to Blizzard's native Guild window.
- **Centralized Settings Panel & Shortcut Cheat Sheet**: Every module's configuration lives cleanly in one searchable Settings Panel, paired with a quick-reference **Shortcuts Cheat Sheet** so you never have to memorize slash commands.
- **Smart Input Autocomplete & Linking**: Shared input widgets supporting item drag-and-drop, Shift-click item linking, item-name autocompletion, and guild/party player-name autocompletion across the entire suite.
- **Guild `@Mentions`**: Get subtle audio/visual callouts when guildmates mention your name, alts, or `@guild` / `@officers` in chat.
- **Distributed Leveling, Class Quest & Attunement Guides**: Built-in progression guides covering optimal leveling zones, spell-granting Class Quests for all 9 classes, and Dungeon/Quest/Raid Keys & Attunements.
- **Diagnostic Error Logger & Profiler**: Captures Lua errors cleanly (`/plberrors`) and monitors addon memory/CPU overhead without interrupting gameplay.
- **German & English Localization**: Full `deDE` and `enUS`/`enGB` UI support out of the box.

---

## Slash Commands

- `/pluribus` or `/hive` — Open the Pluribus Hub
- `/plberrors [clear|test]` — Inspect or clear captured error diagnostics
- `/guides` — Jump directly to Leveling, Class Quest & Attunement Guides

---

## Acknowledgments & Special Thanks

Pluribus Core is built from scratch in Lua 5.1 for Warcraft Forever 1.60.1, inspired by the architectural excellence of core World of Warcraft community projects:

- **BugSack & BugGrabber** by *Funkeh (funkydude)* — for inspiring clean, non-intrusive Lua error capture and diagnostic review.
- **Titan Panel** by *HonorGoG* & contributors — for inspiring unified hub access and quick utility readouts.
- **Questie** by the *Questie Team* (*BreakBB*, *Schaka* & contributors) — for inspiring clean quest-log integration and objective tracking interoperability.
- **Ace3, LibStub, CallbackHandler & LibDataBroker** (*Nevcairiel*, *Kaelten*, *Cladhaire*, *Tekkub*, *Elkano* & contributors) — for establishing the modular event-driven WoW addon architecture conventions that inspired Pluribus's shared core design.

Thank you to these authors and the broader WoW addon community!
