import Foundation

// Minimal macOS .app bundle launcher for BudgetSpin receipt sync.
// Gives launchd a dedicated TCC identity (Files & Folders -> Documents only)
// instead of granting Full Disk Access to system python3.

let info = Bundle.main.infoDictionary ?? [:]
let cliArgs = Array(CommandLine.arguments.dropFirst())

let scriptPath: String
let configPath: String

if cliArgs.count >= 1 {
    scriptPath = cliArgs[0]
    configPath = cliArgs.count >= 2
        ? cliArgs[1]
        : ((info["BudgetSpinConfigPath"] as? String) ?? (NSHomeDirectory() + "/.config/budgetspin-receipts/config.json"))
} else if let bundleScript = info["BudgetSpinSyncScript"] as? String, !bundleScript.isEmpty {
    scriptPath = bundleScript
    configPath = (info["BudgetSpinConfigPath"] as? String)
        ?? (NSHomeDirectory() + "/.config/budgetspin-receipts/config.json")
} else {
    fputs("{\"status\":\"error\",\"error\":\"BudgetSpinSyncScript not configured in Info.plist\"}\n", stderr)
    exit(2)
}

guard scriptPath.hasPrefix("/"), configPath.hasPrefix("/") else {
    fputs("{\"status\":\"error\",\"error\":\"Script and config paths must be absolute\"}\n", stderr)
    exit(2)
}

let proc = Process()
proc.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
proc.arguments = [scriptPath, "--config", configPath]
proc.standardInput = FileHandle.nullDevice
proc.standardOutput = FileHandle.standardOutput
proc.standardError = FileHandle.standardError

do {
    try proc.run()
    proc.waitUntilExit()
    exit(proc.terminationStatus)
} catch {
    fputs("{\"status\":\"error\",\"error\":\"Failed to execute python3\"}\n", stderr)
    exit(1)
}
