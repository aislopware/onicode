// swift-tools-version: 6.0
import Foundation
import PackageDescription

let packageDir = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
let releaseLibDir = packageDir
    .appendingPathComponent("../onicode-broker/target/release")
    .standardizedFileURL.path
let debugLibDir = packageDir
    .appendingPathComponent("../onicode-broker/target/debug")
    .standardizedFileURL.path
let envLibDir = ProcessInfo.processInfo.environment["ONI_VAULT_CORE_LIB_DIR"]?
    .trimmingCharacters(in: .whitespacesAndNewlines)

let vaultCoreLibDir: String = {
    if let envLibDir, !envLibDir.isEmpty {
        return envLibDir
    }
    let fm = FileManager.default
    if fm.fileExists(atPath: "\(releaseLibDir)/liboni_vault_core.a") {
        return releaseLibDir
    }
    return debugLibDir
}()

let vaultCoreLinkerSettings: [LinkerSetting] = [
    .unsafeFlags(["-L\(vaultCoreLibDir)", "-loni_vault_core"]),
    .linkedFramework("Security"),
    .linkedFramework("CoreFoundation"),
    .linkedFramework("SystemConfiguration"),
    .linkedFramework("LocalAuthentication"),
]

let package = Package(
    name: "OnicodeApprover",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .library(name: "OniApproverCore", targets: ["OniApproverCore"]),
        .executable(name: "onicode-approver", targets: ["OniApproverApp"]),
    ],
    targets: [
        .target(
            name: "COniVaultCore",
            path: "Sources/COniVaultCore",
            publicHeadersPath: "include"
        ),
        .target(
            name: "OniApproverCore",
            dependencies: ["COniVaultCore"],
            path: "Sources/OniApproverCore",
            linkerSettings: vaultCoreLinkerSettings
        ),
        .executableTarget(
            name: "OniApproverApp",
            dependencies: ["OniApproverCore"],
            path: "Sources/OniApproverApp",
            linkerSettings: vaultCoreLinkerSettings + [
                .linkedFramework("AppKit"),
                .linkedFramework("SwiftUI"),
            ]
        ),
        .testTarget(
            name: "OniApproverCoreTests",
            dependencies: ["OniApproverCore"],
            path: "Tests/OniApproverCoreTests",
            linkerSettings: vaultCoreLinkerSettings
        ),
    ]
)
