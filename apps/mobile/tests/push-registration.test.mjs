/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createPushRegistration } from "../lib/push-registration.ts";

function harness(overrides = {}) {
  let generation = 1;
  let stored = null;
  let fetches = 0;
  let permissionReads = 0;
  let permissionPrompts = 0;
  let status = "";
  const posts = [];
  const tokens = overrides.tokens || ["ExponentPushToken[one]"];
  const natives = overrides.natives || ["native-one"];
  const push = createPushRegistration({
    sessionGeneration: () => generation,
    getPermissions: async () => {
      permissionReads++;
      return overrides.permissions || { granted: true, canAskAgain: true };
    },
    requestPermissions: async () => {
      permissionPrompts++;
      return overrides.promptPermissions || overrides.permissions || { granted: true, canAskAgain: true };
    },
    getNativeToken: async () => {
      const native = {type: "ios", data: natives[0]};
      if (overrides.echoNative !== false) void push.register(false, native);
      return native;
    },
    getExpoPushToken: async (native) => {
      fetches++;
      if (fetches > 8) throw Error("recursive getExpoPushTokenAsync");
      const index = Math.min(fetches - 1, tokens.length - 1);
      assert.equal(native.data, natives[Math.min(index, natives.length - 1)]);
      if (overrides.fetchDelay) await overrides.fetchDelay();
      return tokens[index];
    },
    readStoredToken: async () => stored,
    writeStoredToken: async (token) => {
      stored = token;
    },
    clearStoredToken: async () => {
      stored = null;
    },
    postDevice: async (token, remove) => {
      posts.push({ token, remove: !!remove });
      if (overrides.onPost) await overrides.onPost(token, !!remove, push);
    },
    onStatus: (value) => {
      status = value;
    },
  });
  return {
    push,
    posts,
    get fetches() {
      return fetches;
    },
    get permissionReads() {
      return permissionReads;
    },
    get permissionPrompts() {
      return permissionPrompts;
    },
    get stored() {
      return stored;
    },
    get status() {
      return status;
    },
    bumpGeneration() {
      generation++;
    },
    setStored(token) {
      stored = token;
    },
  };
}

test("recursive listener echoes during getExpoPushTokenAsync do not restack token fetches or POSTs", async () => {
  const env = harness();
  await env.push.register();
  await env.push.register(false, {type:"ios",data:"native-one"});
  await env.push.register(false, {type:"ios",data:"native-one"});
  assert.equal(env.fetches, 1);
  assert.deepEqual(env.posts, [{ token: "ExponentPushToken[one]", remove: false }]);
  assert.equal(env.stored, "ExponentPushToken[one]");
  assert.equal(env.status, "Connected to this phone");
});

test("overlapping foreground and retry share one in-flight registration", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const env = harness({
    fetchDelay: () => gate,
  });
  const first = env.push.register();
  const second = env.push.register();
  const third = env.push.register();
  release();
  await Promise.all([first, second, third]);
  assert.equal(env.fetches, 1);
  assert.equal(env.posts.length, 1);
});

test("native token rotation during POST registers the replacement and removes the old token", async () => {
  const env = harness({
    tokens: ["ExponentPushToken[one]", "ExponentPushToken[two]"],
    natives: ["native-one", "native-two"],
    onPost: async (token, remove, push) => {
      if (!remove && token === "ExponentPushToken[one]") void push.register(false, {type:"ios",data:"native-two"});
    },
  });
  await env.push.register();
  assert.deepEqual(env.posts, [
    { token: "ExponentPushToken[one]", remove: false },
    { token: "ExponentPushToken[one]", remove: true },
    { token: "ExponentPushToken[two]", remove: false },
  ]);
  assert.equal(env.stored, "ExponentPushToken[two]");
  assert.equal(env.fetches, 2);
});

test("foreground revalidates, a stale account cannot register", async () => {
  const env = harness({ echoNative: false });
  await env.push.register();
  await env.push.register();
  assert.equal(env.posts.length, 2);
  env.bumpGeneration();
  await env.push.register();
  assert.equal(env.posts.length, 2);
});

test("explicit prompt uses requestPermissions and auto registration never prompts", async () => {
  const env = harness({
    echoNative: false,
    permissions: { granted: false, canAskAgain: true },
    promptPermissions: { granted: true, canAskAgain: true },
  });
  await env.push.register();
  assert.equal(env.permissionReads, 1);
  assert.equal(env.permissionPrompts, 0);
  assert.equal(env.posts.length, 0);
  assert.equal(env.status, "Allow alerts on this phone");
  await env.push.register(true);
  assert.equal(env.permissionPrompts, 1);
  assert.equal(env.posts.length, 1);
});

test("logout during token lookup prevents registration", async () => {
  const env = harness({fetchDelay: async () => env.bumpGeneration()});
  await env.push.register();
  assert.equal(env.posts.length, 0);
  assert.equal(env.stored, null);
});

test("a late callback from an unmounted session is ignored", async () => {
  const env = harness();
  env.push.dispose();
  await env.push.register(false, {type:"ios",data:"native-two"});
  assert.equal(env.fetches, 0);
});
