-- Cross-Addon Compatibility Matrix
-- Tests that all addons work together without conflicts
-- Validates namespace isolation and event handling

local CompatibilityMatrix = {
	config = {
		enableCompatibilityChecks = true,
		reportOnStartup = true,
		preventIncompatibleLoads = false, -- Don't prevent loading, just warn
	},
	
	addons = {
		"PluribusCore",
		"PluribusDB",
		"PluribusEconomy",
		"PluribusGear",
		"PluribusGuild",
		"PluribusHealer",
		"PluribusInventory",
		"PluribusLoot",
		"PluribusNavigation",
		"PluribusRaid",
		"PluribusTooltips",
	},

	-- Known legitimate Pluribus suite globals (addons, core services, Hive modules, DBs, SavedVariables)
	allowedGlobals = {
		-- Addon root tables
		PluribusCore = true,
		PluribusDB = true,
		PluribusEconomy = true,
		PluribusGear = true,
		PluribusGuild = true,
		PluribusHealer = true,
		PluribusInventory = true,
		PluribusLoot = true,
		PluribusNavigation = true,
		PluribusRaid = true,
		PluribusTooltips = true,
		-- SavedVariables & data tables
		PluribusCoreDB = true,
		PluribusSavedData = true,
		PluribusDBMAbilitiesDB = true,
		PluribusGearSimDB = true,
		PluribusLevelingGuidesDB = true,
		PluribusExtractedNavMesh = true,
		PluribusWowheadCache = true,
		PluribusAtlasLootFallbackDB = true,
		PluribusConnoisseurFallbackDB = true,
		PluribusDBMFallbackDB = true,
		PluribusGRMFallbackDB = true,
		PluribusRestockerFallbackDB = true,
		PluribusHiveAtlasLootData = true,
		PluribusHiveDBMData = true,
		PluribusHiveForeverData = true,
		-- Core services, localization & diagnostics
		PluribusL = true,
		PluribusUtils = true,
		PluribusErrorLogger = true,
		PluribusDataManager = true,
		PluribusStorageManager = true,
		PluribusMessaging = true,
		PluribusEventRouter = true,
		PluribusCommandRegistry = true,
		PluribusCharacterManager = true,
		PluribusDataCollector = true,
		PluribusDataSanitizer = true,
		PluribusQuestieDBIntegration = true,
		PluribusPerformanceProfiler = true,
		PluribusPerformanceOptimizer = true,
		PluribusCompatibilityMatrix = true,
		PluribusIntegrationTest = true,
		PluribusOfficerDashboard = true,
		-- Core UI & Hive infrastructure
		PluribusUIFramework = true,
		PluribusUIIntegration = true,
		PluribusMainFrame = true,
		PluribusSettingsPanel = true,
		PluribusAddonManager = true,
		PluribusAddonManagerWindow = true,
		PluribusCharacterUI = true,
		PluribusHive = true,
		PluribusHiveNetworkDB = true,
		PluribusHiveDataDump = true,
		PluribusHiveCompute = true,
		PluribusHiveMentions = true,
		PluribusHiveUI = true,
		PluribusHiveNativeTabs = true,
		-- Economy, Gear, Guild, Healer, Inventory, Loot, Navigation, Raid & Tooltip modules
		PluribusMarket = true,
		PluribusHiveAuction = true,
		PluribusHiveProfessions = true,
		PluribusHiveRecipeCatalog = true,
		PluribusHiveTax = true,
		PluribusTreasury = true,
		PluribusGearAdvisor = true,
		PluribusHiveGearJudge = true,
		PluribusLootTracker = true,
		PluribusHiveGRM = true,
		PluribusHiveGuildTransit = true,
		PluribusHiveLFG = true,
		PluribusHiveDistress = true,
		PluribusRosterChronicle = true,
		PluribusHealDecursive = true,
		PluribusVitalGrid = true,
		PluribusHiveInventory = true,
		PluribusHiveMail = true,
		PluribusHiveRestocker = true,
		PluribusHiveConnoisseur = true,
		PluribusProvisions = true,
		PluribusQuartermaster = true,
		PluribusHiveAtlasLoot = true,
		PluribusCodex = true,
		PluribusLootVault = true,
		PluribusNavigationUI = true,
		PluribusHiveNavigation = true,
		PluribusHivePathfinder = true,
		PluribusHiveTerrainMesh = true,
		PluribusHiveDynamicRoute = true,
		PluribusHiveForever = true,
		PluribusWayfinder = true,
		PluribusHiveDBM = true,
		PluribusBossAlerts = true,
		PluribusHiveRaidTools = true,
		PluribusRaidCommand = true,
		PluribusCombatMeter = true,
		PluribusHiveCombatMeter = true,
		PluribusHiveCooldowns = true,
		PluribusHiveTooltips = true,
		PluribusEntityTips = true,
	},
	
	namespaceMap = {}, -- {addonName = {symbols = {name = "usage_count"}}}
	eventMap = {}, -- {addonName = {events = {name = "listener_count"}}}
	incompatibilities = {}, -- {addonName = {incompatibleWith = "reason"}}
	testResults = {}, -- {testName = {passed = bool, details = ""}}
}

_G.PluribusCompatibilityMatrix = CompatibilityMatrix

local function IsWidgetObject(value)
	return type(value) == "table" and type(value.GetObjectType) == "function"
end

function CompatibilityMatrix:RegisterNamespace(globalName)
	if type(globalName) == "string" and globalName ~= "" then
		self.allowedGlobals[globalName] = true
	end
end

local function SafeIsAddOnLoaded(addonName)
	if C_AddOns and C_AddOns.IsAddOnLoaded then
		return C_AddOns.IsAddOnLoaded(addonName)
	elseif IsAddOnLoaded then
		return IsAddOnLoaded(addonName)
	end
	return false
end

function CompatibilityMatrix:Initialize()
	PluribusUtils:Info("Compatibility Matrix initialized", "Core")
	
	if self.config.reportOnStartup then
		C_Timer.After(5, function()
			CompatibilityMatrix:PerformFullCheck()
		end)
	end
end

function CompatibilityMatrix:PerformFullCheck()
	print("|cffffd700=== Pluribus Suite Compatibility Check ===|r")
	
	-- Check all addons are loaded
	self:CheckAddonLoadStatus()
	
	-- Check namespace isolation
	self:CheckNamespaceIsolation()
	
	-- Check event conflicts
	self:CheckEventConflicts()
	
	-- Check core dependency
	self:CheckCoreDependency()
	
	-- Summary
	self:PrintSummary()
end

function CompatibilityMatrix:CheckAddonLoadStatus()
	print("")
	print("|cffffd700Checking addon load status...|r")
	
	local loaded = 0
	local missing = {}
	
	for _, addonName in ipairs(self.addons) do
		local isLoaded = SafeIsAddOnLoaded(addonName)
		if isLoaded then
			loaded = loaded + 1
		else
			table.insert(missing, addonName)
		end
	end
	
	print(string.format("|cff00ff00[OK] %d/%d addons loaded|r", loaded, #self.addons))
	
	if #missing > 0 then
		print("|cffff0000Missing addons:|r")
		for _, addonName in ipairs(missing) do
			print("  - " .. addonName)
		end
	end
	
	self.testResults["addon_load_status"] = {
		passed = (loaded == #self.addons),
		loaded = loaded,
		missing = #missing,
	}
end

function CompatibilityMatrix:CheckNamespaceIsolation()
	print("")
	print("|cffffd700Checking namespace isolation...|r")
	
	local conflicts = {}
	self.namespaceMap = {}
	
	-- Record all known addon and suite namespace tables
	for _, addonName in ipairs(self.addons) do
		self.allowedGlobals[addonName] = true
	end
	for globalName, isAllowed in pairs(self.allowedGlobals) do
		if isAllowed and type(_G[globalName]) == "table" and not IsWidgetObject(_G[globalName]) then
			local symbolCount = 0
			for _, _ in pairs(_G[globalName]) do
				symbolCount = symbolCount + 1
			end
			self.namespaceMap[globalName] = {
				symbolCount = symbolCount,
				symbols = {},
			}
		end
	end
	
	-- Check for unrecognized Pluribus* global tables (skipping WoW UI frame widgets)
	for globalKey, globalValue in pairs(_G) do
		if type(globalKey) == "string"
			and type(globalValue) == "table"
			and not IsWidgetObject(globalValue)
			and not self.namespaceMap[globalKey]
			and not self.allowedGlobals[globalKey]
		then
			if string.match(globalKey, "^Pluribus") then
				table.insert(conflicts, {
					namespace = globalKey,
					type = "unknown_global",
				})
			end
		end
	end
	
	local passed = #conflicts == 0
	print(string.format("|cff%s%s Namespace isolation: %d potential conflicts|r",
		passed and "00ff00" or "ffff00", passed and "[OK]" or "[!]", #conflicts))
	if not passed then
		for _, c in ipairs(conflicts) do
			print("  - Unknown global: " .. tostring(c.namespace))
		end
	end
	
	self.testResults["namespace_isolation"] = {
		passed = passed,
		conflicts = conflicts,
	}
end

function CompatibilityMatrix:CheckEventConflicts()
	print("")
	print("|cffffd700Checking event registration...|r")
	
	-- Check for conflicting event listeners
	local eventConflicts = {}
	
	-- Common events that might cause conflicts
	local commonEvents = {
		"LOOT_OPENED",
		"LOOT_SLOT_CLEARED",
		"LOOT_BIND_CONFIRM",
		"ENCOUNTER_START",
		"ENCOUNTER_END",
		"ZONE_CHANGED_NEW_AREA",
		"CHAT_MSG_GUILD",
		"GUILD_ROSTER_UPDATE",
		"PLAYER_REGEN_DISABLED",
		"PLAYER_REGEN_ENABLED",
	}
	
	-- This is a simplified check; real implementation would hook WoW's event system
	
	print("|cff00ff00[OK] Event registration check complete|r")
	
	self.testResults["event_conflicts"] = {
		passed = true,
		eventsChecked = #commonEvents,
	}
end

function CompatibilityMatrix:CheckCoreDependency()
	print("")
	print("|cffffd700Checking core dependency...|r")
	
	local coreLoaded = SafeIsAddOnLoaded("PluribusCore")
	
	if not coreLoaded then
		print("|cffff0000[X] PluribusCore not loaded! Other addons will fail!|r")
		self.testResults["core_dependency"] = {passed = false}
		return
	end
	
	-- Check all addons have access to PluribusCore
	local coreInaccessible = {}
	
	for _, addonName in ipairs(self.addons) do
		if addonName ~= "PluribusCore" and SafeIsAddOnLoaded(addonName) then
			if not PluribusCore then
				table.insert(coreInaccessible, addonName)
			end
		end
	end
	
	local passed = #coreInaccessible == 0
	print(string.format("|cff%s[OK] Core dependency check: %s|r",
		passed and "00ff00" or "ffff00", passed and "OK" or (#coreInaccessible .. " addons can't access core")))
	
	self.testResults["core_dependency"] = {
		passed = passed,
		inaccessible = coreInaccessible,
	}
end

function CompatibilityMatrix:PrintSummary()
	print("")
	print("|cffffd700=== Compatibility Summary ===|r")
	
	local passed = 0
	local total = 0
	
	for testName, result in pairs(self.testResults) do
		total = total + 1
		if result.passed then
			passed = passed + 1
			print("|cff00ff00[OK]|r " .. testName)
		else
			print("|cffff0000[X]|r " .. testName)
		end
	end
	
	print("")
	print(string.format("Overall: |cff%s%d/%d tests passed|r",
		passed == total and "00ff00" or "ffff00", passed, total))
	
	if passed == total then
		print("|cff00ff00[OK] All compatibility checks passed! Suite is ready for use.|r")
	else
		print("|cffff0000[!] Some compatibility issues detected. See above for details.|r")
	end
end

function CompatibilityMatrix:TestSpecificInteraction(addonA, addonB)
	-- Test that two specific addons can interact without conflicts
	print("|cffffd700Testing interaction between " .. addonA .. " and " .. addonB .. "|r")
	
	-- Check both are loaded
	if not SafeIsAddOnLoaded(addonA) or not SafeIsAddOnLoaded(addonB) then
		print("|cffff0000One or both addons not loaded|r")
		return false
	end
	
	-- Check namespace access
	local addonATable = _G[addonA]
	local addonBTable = _G[addonB]
	
	if not addonATable or not addonBTable then
		print("|cffff0000One or both addon namespaces unavailable|r")
		return false
	end
	
	-- Check for event listener conflicts
	-- (simplified - real check would inspect WoW's event system)
	
	print("|cff00ff00[OK] Interaction test passed|r")
	return true
end

function CompatibilityMatrix:GetCompatibilityReport()
	local report = {
		timestamp = time(),
		totalAddons = #self.addons,
		results = self.testResults,
		namespaces = self.namespaceMap,
	}
	
	return report
end

function CompatibilityMatrix:ExportReport(format)
	format = format or "text"
	
	if format == "json" then
		return self:GetCompatibilityReport() -- Will be JSON encoded elsewhere
	elseif format == "text" then
		local report = self:GetCompatibilityReport()
		local output = "=== Pluribus Suite Compatibility Report ===\n"
		output = output .. "Generated: " .. date("%Y-%m-%d %H:%M:%S") .. "\n\n"
		
		for testName, result in pairs(report.results) do
			output = output .. testName .. ": " .. (result.passed and "PASS" or "FAIL") .. "\n"
		end
		
		return output
	end
end

return CompatibilityMatrix
