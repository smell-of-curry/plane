# Plane Workspace for iOS and Android

This Expo client signs in to a single Community Edition deployment that runs the team, workflow and QA endpoints in this fork. It uses native tabs, text input, camera and file pickers, push registration and the system share sheet. The client does not load Plane in a WebView.

## Configure a deployment

Use this directory as a standalone npm project. Its lockfile and Expo dependencies are independent of the root pnpm workspace. Use Node 24.12 or newer. Copy the source into a clean build directory, run `npm ci`, and add `app.private.json` beside `app.config.js`. This deployment file is ignored by Git and deliberately travels to the build server. Only include public installation metadata. Never include tokens, signing keys, API keys, credentials or private links.

```json
{
  "name": "Plane Workspace",
  "slug": "plane-workspace",
  "owner": "your-expo-account",
  "projectId": "00000000-1111-2222-3333-444444444444",
  "identifier": "com.example.plane",
  "origin": "https://plane.example.com",
  "workspace": "example",
  "scheme": "plane-workspace"
}
```

Use the account, project UUID and identifier registered for this app. The Expo project slug and the Plane workspace slug are separate settings. The origin must be HTTPS without a path. The native app displays the deployment before asking for credentials. It accepts an existing Plane password or an email code when the server selects that method. The operating system's cookie store holds the standard Plane session.

## Verify and build

Run the checks on CI or an isolated host. Keep release signing on a trusted machine.

```sh
npm ci
npm run check
npm test
npx expo export --platform android
npx expo export --platform ios
```

The [iOS navigation workflow](../../.github/workflows/mobile-ios.yml) builds a temporary simulator app and tests it against a [local fixture](../../.github/mobile-ios/fixture.mjs). It uses synthetic people, projects and messages. The test configuration and HTTP exception belong only to the temporary copy on the runner. The `iphone-navigation` artifact includes screenshots, request counts and layout measurements.

## Native releases

Use Node 24, the locked npm dependencies and the same reviewed commit for both platforms. The release scripts require no Expo login, EAS Build, EAS Submit or hosted version counter. The Expo SDK and the existing push project remain in use.

1. Reserve a positive integer greater than the latest build in both the Android catalog and App Store Connect. Record the number and source revision together. Never reuse a published number.
2. On the Linux Android builder or Mac archive host, stage a fresh copy of the tracked mobile source and the public installation metadata. Only the signing host needs signing files. Use JDK 17 and the Android SDK matching React Native for Android, or Xcode and CocoaPods for iOS.
3. Run the corresponding command from the staged mobile directory. Each invocation needs a clean directory. Keep artifacts private.

```sh
# Set ROOT to the repository checkout and BUILD to the reserved integer.
bash "$ROOT/.github/mobile-release/build.sh" android "$BUILD" "$PWD/out"
# In a separate staging directory on macOS
nice -n 15 bash "$ROOT/.github/mobile-release/build.sh" ios "$BUILD" "$PWD/out"
```

The Android builder creates an unsigned release APK in `out/unsigned.tar.gz`. Transfer the archive over SSH and verify the digest before extracting it on the signing host. The Mac creates `out/Plane.xcarchive`. Apply the original signing identities so that existing installs keep their update path. Keep the owner-only `PLANE_SIGNING_DIR` outside the repository with `app.private.json`, the deployment's `assetlinks.json`, and `credentials.json` in the [local credentials format](https://docs.expo.dev/app-signing/local-credentials/) with its relative key and profile files. Android needs aapt on PATH and either apksigner on PATH or an explicit APKSIGNER_JAR with Java. The iOS signer handles one application target with push and associated domains. Review the entitlements before adding capabilities or extensions.

```sh
python3 "$ROOT/.github/mobile-release/sign.py" android "$BUILD" app-release-unsigned.apk "Plane-$BUILD.apk"
python3 "$ROOT/.github/mobile-release/sign.py" ios "$BUILD" out/Plane.xcarchive "Plane-$BUILD.ipa"
```

Signing prints the SHA-256 digest. It does not publish either binary. Keep the previous catalog entry until an upgrade has been checked. For a separately authorized Apple submission, configure `apple.json` in the signing directory with `keyId`, `issuer` and the absolute `keypath` to the App Store Connect key. Run `python3 "$ROOT/.github/mobile-release/upload.py" "Plane-$BUILD.ipa" --sha256 "$DIGEST"` to validate with Apple. Add `--upload` only for an approved upload. Confirm processing and tester access in App Store Connect before announcing availability.

## Notifications and links

- Keep the APNs key on the existing Expo push project. On Android, register the package in Firebase, set `GOOGLE_SERVICES_JSON` to the local client configuration file during Android prebuild and associate the matching FCM v1 sender key with the Expo push project. Build a new binary after changing the Firebase file.
- The server sends Expo push notifications to registered devices. Enabling mobile notifications in Settings requests permission on the current phone. Mobile alert preferences, quiet hours, conversation muting and device removal use the same team API as the web client.
- The foreground client listens on `/live/team/{workspace}/events`, revalidates when the app returns to the foreground and retries dropped streams. Visible alerts contain generic activity labels. Without Android push provisioning the APK still syncs in the foreground.
- Serve `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` with the deployment's signed app identifiers. Verify the Apple team ID, Android SHA-256 certificate fingerprint and HTTPS origin. Test both a conversation message and a work item link.
- Camera and file uploads use the instance's attachment policy. Chats upload multipart files directly to Plane. Work item evidence follows the existing signed object-storage upload and completion flow. Object storage receives the signed form without Plane cookies.

## Device acceptance

Use two temporary members in a private test workspace. Sign in with the native app and web client, message between them, then reload both. Try a mention, a group with an agent, an attachment, a reply and a request. Disconnect during a send, reopen the conversation, reconnect and retry. Confirm the draft is recovered and the message appears once. Draft text uses SecureStore and files reference temporary picker locations that can expire.

Check foreground alerts and a background push on a physical device. Open the exact message from a notification. Try a muted conversation and a quiet period. Confirm that scrolling an older or searched page does not acknowledge newer messages. Remove a member, refresh, and verify private conversations are unavailable. Sign out and verify that drafts are cleared.

Switch among all four tabs several times. Your work should keep its position and pull-to-refresh should still work. From Projects, open a project, search Modules, open one and clear the filter. Check All work items and the empty module list. Create an item from a module and verify membership on the web.

In a short conversation, confirm the first message is below the title. With the keyboard open, type several lines, send and start a second message. Check the draft after leaving and reopening. Open conversation options, search and return to the latest messages. Repeat in landscape and verify that the keyboard, controls and message list remain separate.

Open a review from Your work. With a lead question open, filter by device and expand a check. Verify the instructions, expected outcome and evidence guidance are readable. No check starts until the question is answered and a tester chooses Start check.

On the board, move an item and check the change on the web. Claim a QA check, report a failure with evidence, switch to an updated preview and verify earlier results remain accessible. Confirm a tester cannot approve QA without permission. Test an eligible approval as a lead on a disposable review. Check light and dark appearances on small and large displays.
