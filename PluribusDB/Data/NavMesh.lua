-- Pluribus Navigation :: Warcraft Forever (1.60.1) Extracted Convex Polygon NavMesh (Stub)
-- Run: python tools/fetch_wowhead_db.py --wow-dir "<Warcraft Forever Folder>"
-- to populate this file with strictly convex Azeroth & Kalimdor walkable polygons and portal edges.
local T = _G.PluribusExtractedNavMesh or {}
_G.PluribusExtractedNavMesh = T
T._meta = T._meta or { version = "2.2.0", format = "convex_poly", source = "none", zones = 0, polys = 0, portals = 0 }
if _G.PluribusDB then _G.PluribusDB.NavMesh = T end
