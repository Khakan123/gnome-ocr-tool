// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "ScreenLens",
    platforms: [
        .macOS(.v13),
    ],
    products: [
        .executable(name: "ScreenLens", targets: ["ScreenLens"]),
    ],
    targets: [
        .executableTarget(
            name: "ScreenLens",
            path: "Sources/ScreenLens"
        ),
    ]
)
