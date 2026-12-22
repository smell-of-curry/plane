/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { requireOptionalNativeModule } from "expo-modules-core";

export type NativeAppIdentity = {
  packageName: string;
  versionCode: number;
  versionName: string;
  signingCertSha256: string;
};

export type PlaneUpdateNative = {
  identity(): Promise<NativeAppIdentity>;
  inspectApk(path: string): Promise<NativeAppIdentity>;
  sha256(path: string): Promise<string>;
  canInstall(): Promise<boolean>;
  openInstallSettings(): Promise<void>;
  install(path: string): Promise<void>;
};

export default requireOptionalNativeModule<PlaneUpdateNative>("PlaneUpdate");
