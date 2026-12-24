#!/usr/bin/env bash
# Run in a fresh copy of apps/mobile with deployment metadata and no signing material.
set -euo pipefail
export CI=1 EXPO_NO_TELEMETRY=1
export PLANE_RELEASE_PLATFORM="${1:?ios or android}" PLANE_BUILD_NUMBER="${2:?build number}"
output="${3:?absolute output directory}"
[[ "$output" = /* && -f app.private.json ]]
mkdir -p "$output"
node -e 'require("./app.config.js")({config:require("./app.json").expo})'
npm ci --no-audit --no-fund
npx --no-install expo prebuild --platform "$1" --no-install
case "$1" in
  ios)
    (cd ios && pod install --silent)
    workspaces=(ios/*.xcworkspace)
    [[ ${#workspaces[@]} = 1 && -d "${workspaces[0]}" ]]
    scheme=$(basename "${workspaces[0]}" .xcworkspace)
    echo 'export FORCE_BUNDLING=1' >> ios/.xcode.env.local
    xcodebuild archive -jobs 3 -workspace "${workspaces[0]}" -scheme "$scheme" -configuration Release \
      -destination 'generic/platform=iOS' -archivePath "$output/Plane.xcarchive" \
      CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
      2>&1 | awk '/error:|^\*\*|^PhaseScriptExecution .*Bundle/ {print substr($0,1,400); fflush()}'
    cd "$output"
    apps=(Plane.xcarchive/Products/Applications/*.app)
    [[ ${#apps[@]} = 1 && -s "${apps[0]}/main.jsbundle" ]]
    [[ $(plutil -extract CFBundleVersion raw "${apps[0]}/Info.plist") = "$2" ]]
    tar -czf unsigned.tar.gz Plane.xcarchive
    ;;
  android)
    cd android
    # React Native's generated release template uses the debug key by default.
    # Override only release signing after its buildTypes block has been evaluated.
    printf "\nandroid.buildTypes.release.signingConfig = null\n" >> app/build.gradle
    bash gradlew --no-daemon --max-workers=3 :app:assembleRelease
    cd app/build/outputs/apk/release
    node -e 'const [apk] = require("./output-metadata.json").elements;
      if (apk.outputFile !== "app-release-unsigned.apk" || apk.versionCode !== Number(process.env.PLANE_BUILD_NUMBER))
        throw Error("Expected an unsigned APK with the requested build number.");'
    tar -czf "$output/unsigned.tar.gz" app-release-unsigned.apk
    ;;
  *) exit 2 ;;
esac
