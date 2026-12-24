/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

const { getDefaultConfig } = require("expo/metro-config");
const config = getDefaultConfig(__dirname);

// lib0's optional React Native crypto dependency is not needed. Use Expo's
// system randomness for Yjs peer identifiers on the phone.
config.resolver.resolveRequest = (context, name, platform) => {
  if (name === "lib0/webcrypto" && (platform === "android" || platform === "ios")) {
    return { type: "sourceFile", filePath: require.resolve("./lib/random.js") };
  }
  return context.resolveRequest(context, name, platform);
};
module.exports = config;
