/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import useSWR from "swr";
import { PhoneOutline, DownloadOutline } from "@makeplane/propel/icons";
import { teamClient } from "@/components/team/client";

type Version = { version: string; build: number };
type AndroidPackage = Version & {
  size: number;
  sha256: string;
  notes?: string;
};
type Catalog = { ios: (Version & { invite_url: string | null }) | null; android: AndroidPackage | null };

export function MobileAppsPage({ workspaceSlug }: { workspaceSlug: string }) {
  const path = `/api/workspaces/${workspaceSlug}/team/mobile/`;
  const { data, error, isLoading } = useSWR<Catalog>(path, async () => (await teamClient.get(path)).data);
  const androidUrl = `/api/workspaces/${workspaceSlug}/team/mobile/android/`;
  return (
    <main className="@container mx-auto flex h-full w-full max-w-3xl flex-col gap-5 overflow-y-auto p-4 sm:p-8">
      <header>
        <div className="mb-2 flex items-center gap-2 text-body-xs-medium text-secondary">
          <PhoneOutline aria-hidden className="size-4" /> Staff downloads
        </div>
        <h1 className="mt-1 text-h4-medium text-primary">Mobile apps</h1>
        <p className="mt-2 max-w-2xl text-body-sm-regular text-secondary">
          Open this page on your phone, install Plane and sign in with your usual team account.
        </p>
      </header>
      {error && (
        <p role="alert" className="rounded-lg border border-subtle p-4 text-body-sm-regular text-secondary">
          Mobile app information is unavailable for this account.
        </p>
      )}
      {isLoading && <p className="text-body-sm-regular text-secondary">Checking available builds…</p>}
      {data && (
        <div className="grid min-w-0 gap-4 @2xl:grid-cols-2">
          <section className="min-w-0 rounded-xl border border-subtle bg-layer-1 p-5">
            <h2 className="text-body-lg-medium text-primary">iPhone and iPad</h2>
            {data.ios ? (
              <>
                <p className="mt-2 text-body-sm-regular text-secondary">
                  TestFlight · {data.ios.version} (build {data.ios.build})
                </p>
                <p className="mt-4 text-body-sm-regular text-primary">
                  First install{" "}
                  <a
                    href="https://apps.apple.com/app/testflight/id899247664"
                    rel="noopener noreferrer"
                    target="_blank"
                    className="text-accent-primary underline"
                  >
                    TestFlight
                  </a>
                  .{" "}
                  {data.ios.invite_url
                    ? "Accept the invite below and tap Install."
                    : "You’ll need an invitation to install Plane."}{" "}
                  Once installed, open Plane in TestFlight to turn on Automatic Updates or tap Update when a build is
                  ready.
                </p>
                {data.ios.invite_url ? (
                  <a
                    href={data.ios.invite_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-5 inline-flex items-center gap-2 rounded-md bg-accent-primary px-3 py-2 text-body-sm-medium text-white"
                  >
                    Join in TestFlight
                  </a>
                ) : (
                  <p className="mt-5 rounded-md bg-layer-2 p-3 text-body-xs-regular text-secondary">
                    Staff invitations aren’t open yet. The link will appear here after Apple approves the beta.
                  </p>
                )}
              </>
            ) : (
              <p className="mt-3 text-body-sm-regular text-secondary">
                We’re preparing the next iPhone build. The TestFlight invite will appear here when it’s ready.
              </p>
            )}
          </section>
          <section className="min-w-0 rounded-xl border border-subtle bg-layer-1 p-5">
            <h2 className="text-body-lg-medium text-primary">Android</h2>
            {data.android ? (
              <>
                <p className="mt-2 text-body-sm-regular text-secondary">
                  Version {data.android.version} · build {data.android.build}
                </p>
                <p className="mt-4 text-body-sm-regular text-primary">
                  Download and open the APK. If Android asks, allow the installation from your browser. Keep your
                  current app installed when updating.
                </p>
                <p className="mt-3 text-caption-md-regular text-tertiary">
                  {(data.android.size / 1024 / 1024).toFixed(1)} MB
                </p>
                {data.android.notes && <p className="mt-2 text-body-xs-regular text-secondary">{data.android.notes}</p>}
                <a
                  className="mt-5 inline-flex items-center gap-2 rounded-md bg-accent-primary px-3 py-2 text-body-sm-medium text-white"
                  download
                  href={androidUrl}
                >
                  <DownloadOutline className="size-4" aria-hidden /> Download APK
                </a>
                <p className="mt-4 text-body-sm-regular text-secondary">
                  {data.android.build >= 7
                    ? "Plane checks for updates when you open it. Tap Update and confirm the installation. You can also check in Settings."
                    : "For updates, download the newer build from this page and open the APK again."}
                </p>
                <details className="mt-4 text-body-xs-regular text-secondary">
                  <summary className="cursor-pointer">Verify the download</summary>
                  <p className="mt-2">SHA-256</p>
                  <code className="break-all select-all">{data.android.sha256}</code>
                </details>
              </>
            ) : (
              <p className="mt-3 text-body-sm-regular text-secondary">
                No Android package is available yet. The next signed build is pending.
              </p>
            )}
          </section>
        </div>
      )}
    </main>
  );
}
