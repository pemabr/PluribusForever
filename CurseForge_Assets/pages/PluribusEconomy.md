<!-- CurseForge Upload Sheet: Pluribus Economy — AH Market, Guild Professions & Finanzamt -->

## CurseForge Summary (Short Description — 162 chars)

```text
Guild-synced Auction House pricing, Auctionator shopping lists, Professions & To-Do crafting planner (/todo), and German-style Finanzamt Guild Taxes (/finanzamt).
```

## CurseForge Listing Metadata

- **Project Title:** Pluribus Economy — AH Market, Guild Professions & Finanzamt
- **Logo File:** `logos/PluribusEconomy.png` (512×512 PNG, transparent background)
- **Suggested Category:** Auctions & Economy / Professions
- **Game Version:** Warcraft Forever 1.60.1 (`Interface: 16001`)
- **Dependencies:** Requires: PluribusCore · Optional: PluribusDB

---

## Project Page Text (Copy & Paste into CurseForge Description)

# Pluribus Economy & Professions

**Pluribus Economy** turns your guild into a coordinated economic powerhouse on **Warcraft Forever 1.60.1**. It combines fast guild-synced Auction House pricing and shopping lists with a shared Profession & Crafting To-Do Planner and a full-featured German-style **Finanzamt** Guild Tax Office.

---

## Key Features

### Auction House Market & Shopping Lists
- **Guild-Synced AH Price Database**: Scan the Auction House once and share min-buyout & market trend prices automatically with your entire guild via HiveMind P2P.
- **Auctionator-Style Buying, Selling & Shopping Lists**: Quickly undercut/post items, track favorite crafting materials, and inspect price history directly inside the Economy hub or item tooltips.

### Guild Professions & To-Do Crafting Planner (`/todo`)
- **Shared Guild Recipe Book**: Search who in your guild can craft any Enchant, Flask, Armor, or Engineering gadget — even when they are offline or on an alt.
- **Crafting & Shopping To-Do List**: Queue target items, break them down into raw materials, and cross-reference prices and alt bank stock.

### Finanzamt — German-Style Guild Taxes (`/finanzamt`, `/tax`)
- **Authentic *Steuerbescheid* (Tax Assessment)**: View your Steuernummer, Steuerklasse, Status-Stempel (`QUITT`, `OFFEN`, `ÜBERFÄLLIG`, `FAHNDUNG`, `BEFREIT`, `KLEINBETRAG`), Brutto-Einnahmen, absetzbare Werbungskosten, Grundfreibetrag, and itemized tax breakdown.
- **Progressive or Flat Tariffs + Sondersteuern**: Configure 4-bracket progressive or flat income tax (ESt), separate Auction House Gewerbe-/Umsatzsteuer, Solidaritätszuschlag (Soli), **Grundfreibetrag**, **Stufen-Freibetrag** (Twink protection), **Kleinbetragsgrenze**, **Haustiersteuer** (Hunter/Warlock pets & companions), **Reittier-/Luxussteuer**, and **Säumniszuschlag** (late fees) — all neatly inside the Settings Panel and synced across the guild.
- **Automatic Werbungskosten Deductions**: Repairs, flight paths, and merchant consumables/reagents are automatically deducted at your guild's configured quota (50% / 75% / 100%).
- **1-Click Guild Bank Payment & Steuerfahndung**: Pay your exact balance directly into the Guild Bank via the attached Finanzamt bar, monitor guild compliance in **Gilden-Kasse** with formal *Mahnung* reminders, review your **Einnahmen & Bilanz** (EÜR & Gold/hr), and flag unexplained offline gold jumps via **Steuerfahndung**.

---

## Slash Commands

- `/finanzamt [bescheid|kasse|bilanz|journal|reset]` — Open Finanzamt views or reset session cashflow
- `/tax` — Open your personal Steuerbescheid
- `/todo` — Open the Guild Professions & Crafting To-Do Planner

---

## Acknowledgments & Special Thanks

Pluribus Economy is an original Lua 5.1 implementation for Warcraft Forever 1.60.1 inspired by these remarkable community projects:

- **Finanzamt – Guild Taxes, German Style** (*Finanzamt* CurseForge project & author) — a huge thank you for the brilliant, authentic German tax-office design (*Steuerbescheid*, progressive tariffs, *Grundfreibetrag*, *Solidaritätszuschlag*, *Werbungskosten*, *Haustiersteuer*, 1-click Guild Bank payment, and *Steuerfahndung*).
- **Auctionator** by *plusmouse*, *borjamacare*, and *flow0284* — for inspiring fast, intuitive Auction House scanning, posting, and shopping list workflows.
- **TradeSkillMaster (TSM)** by the *TSM Team* (*Gumdrops*, *Resike*, *h3ggers*, *SigSigTSM*) — for inspiring crafting material cost breakdowns and guild economy tracking.

Thank you to these authors for setting the gold standard for WoW economy addons!
