/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import useSWR from "swr";
import { Button } from "@makeplane/propel/components/button";
import { teamClient } from "@/components/team/client";

type PackageInfo = {
  version: string;
  build: number;
  size?: number;
  sha256?: string;
  notes?: string;
  invite_url?: string | null;
};
type Catalog = { ios: PackageInfo | null; android: PackageInfo | null };

export function MobileAppsPage({ workspaceSlug }: { workspaceSlug: string }) {
  const path = `/api/workspaces/${workspaceSlug}/team/mobile/`;
  const { data, error, isLoading } = useSWR<Catalog>(path, async () => (await teamClient.get(path)).data);
  const androidUrl = `/api/workspaces/${workspaceSlug}/team/mobile/android/`;
  return (
    <main className="mx-auto flex h-full w-full max-w-3xl flex-col gap-5 overflow-y-auto p-4 sm:p-8">
      <header>
        <p className="text-body-xs-medium text-accent-primary">POKÉBEDROCK · STAFF</p>
        <h1 className="mt-1 text-h4-medium text-primary">Mobile apps</h1>
        <p className="mt-2 max-w-2xl text-body-sm-regular text-secondary">
          Install the companion app to keep up with your team from your phone.
        </p>
      </header>
      {error && (
        <p role="alert" className="rounded-lg border border-subtle p-4 text-body-sm-regular text-secondary">
          Mobile app information is unavailable for this account.
        </p>
      )}
      {isLoading && <p className="text-body-sm-regular text-secondary">Checking available builds…</p>}
      {data && (
        <div className="grid gap-4 sm:grid-cols-2">
          <section className="rounded-xl border border-subtle bg-layer-1 p-5">
            <h2 className="text-body-lg-medium text-primary">iPhone and iPad</h2>
            {data.ios ? (
              <>
                <p className="mt-2 text-body-sm-regular text-secondary">
                  TestFlight · {data.ios.version} (build {data.ios.build})
                </p>
                <p className="mt-4 text-body-sm-regular text-primary">
                  Open the invite on your iPhone or iPad, accept it in TestFlight, then tap Install. TestFlight keeps
                  the beta current; open TestFlight and install an update when one appears.
                </p>
                {data.ios.invite_url ? (
                  <Button
                    className="mt-5"
                    variant="primary"
                    size="sm"
                    stretch="auto"
                    label="Open TestFlight"
                    onClick={() => window.open(data.ios!.invite_url!, "_blank", "noopener,noreferrer")}
                  />
                ) : (
                  <p className="mt-5 rounded-md bg-layer-2 p-3 text-body-xs-regular text-secondary">
                    Invite link pending. Ask the mobile release owner to add this workspace’s current TestFlight invite.
                  </p>
                )}
              </>
            ) : (
              <p className="mt-3 text-body-sm-regular text-secondary">
                No iOS build is listed yet. TestFlight review or staff access is pending.
              </p>
            )}
          </section>
          <section className="rounded-xl border border-subtle bg-layer-1 p-5">
            <h2 className="text-body-lg-medium text-primary">Android</h2>
            {data.android ? (
              <>
                <p className="mt-2 text-body-sm-regular text-secondary">
                  Version {data.android.version} · build {data.android.build}
                </p>
                <p className="mt-4 text-body-sm-regular text-primary">
                  Download the signed APK, open it on your device, and approve installation if Android asks. To update,
                  download and install the newer build; keep the existing app to preserve its data.
                </p>
                <p className="mt-3 text-caption-md-regular text-tertiary">
                  {(data.android.size! / 1024 / 1024).toFixed(1)} MB · SHA-256 {data.android.sha256?.slice(0, 16)}…
                </p>
                {data.android.notes && <p className="mt-2 text-body-xs-regular text-secondary">{data.android.notes}</p>}
                <a
                  className="mt-5 inline-flex rounded-md bg-accent-primary px-3 py-2 text-body-sm-medium text-on-color"
                  href={androidUrl}
                >
                  Download signed APK
                </a>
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
