// swift-tools-version: 6.0
import PackageDescription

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
            path: "Sources/OniApproverCore"
        ),
        .executableTarget(
            name: "OniApproverApp",
            dependencies: ["OniApproverCore"],
            path: "Sources/OniApproverApp"
        ),
        .testTarget(
            name: "OniApproverCoreTests",
            dependencies: ["OniApproverCore"],
            path: "Tests/OniApproverCoreTests"
        ),
    ]
)
