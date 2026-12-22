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

Run checks and builds on CI or an isolated build host.

```sh
npm ci
npm run check
npm test
npx expo export --platform android
npx expo export --platform ios
```

The [iOS navigation workflow](../../.github/workflows/mobile-ios.yml) builds a temporary simulator app and tests it against a [local fixture](../../.github/mobile-ios/fixture.mjs). It uses synthetic people, projects and messages. The test configuration and HTTP exception belong only to the temporary copy on the runner. The `iphone-navigation` artifact includes screenshots, request counts and layout measurements.

Use EAS CLI 27.5 or newer. Configure the project's signing credentials, check the account's available build capacity and use the matching profile.

| Profile              | EAS command                                       | Artifact                      |
| -------------------- | ------------------------------------------------- | ----------------------------- |
| Internal Android     | `eas build --profile internal --platform android` | Signed APK                    |
| Internal iOS testing | `eas build --profile testflight --platform ios`   | Signed archive for TestFlight |
| iOS simulator        | `eas build --profile simulator --platform ios`    | Simulator package             |

Creating the signed iOS archive does not upload it to TestFlight. Create a matching app record in App Store Connect and supply its numeric app ID in a private submit profile. Select the completed iOS build by ID and limit access to the intended internal testers. The included profiles have no automatic submission or public release step.

## Notifications and links

- Configure the APNs key on the same EAS project as the iOS signing profile. On Android, register the package in Firebase, set the EAS preview file variable `GOOGLE_SERVICES_JSON` and associate the matching FCM v1 key with the EAS project. Build a new binary after changing the Firebase file.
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
