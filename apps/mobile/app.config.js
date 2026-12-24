// Each deployment supplies its own public runtime identity in an excluded build staging directory.
const fs = require("node:fs");
const path = require("node:path");

module.exports = ({ config }) => {
  const filename = path.join(__dirname, "app.private.json");
  const identity = fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename, "utf8")) : {};
  const platform = process.env.PLANE_RELEASE_PLATFORM;
  const build = process.env.PLANE_BUILD_NUMBER;
  if (platform !== undefined || build !== undefined) {
    if (!["android", "ios"].includes(platform) || !/^[1-9]\d{0,9}$/.test(build || "") || Number(build) > 2100000000) {
      throw Error("Supply the native platform and a positive release build number.");
    }
    for (const key of ["name", "identifier", "scheme", "slug", "workspace", "projectId", "origin"]) {
      if (typeof identity[key] !== "string" || !identity[key].trim()) throw Error("Missing release identity: " + key);
    }
    if (identity.identifier === "com.example.plane" || new URL(identity.origin).hostname === "plane.example.com") {
      throw Error("Refusing to release a sample deployment.");
    }
  }
  const origin = new URL(identity.origin || "https://plane.example.com");
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  ) {
    throw Error("Plane needs an HTTPS origin.");
  }
  const slug = identity.workspace || "example";
  if (!/^[a-zA-Z0-9_-]+$/.test(slug)) throw Error("Invalid workspace slug.");
  const identifier = identity.identifier || "com.example.plane";
  // Keep the Xcode target ASCII while retaining the localized display name.
  const displayName = identity.name || config.name;
  const targetName =
    displayName
      .normalize("NFKD")
      .replace(/[^a-zA-Z0-9 ]/g, "")
      .trim() || config.name;
  return {
    ...config,
    name: platform === "android" ? displayName : targetName,
    slug: identity.slug || config.slug,
    scheme: identity.scheme || config.scheme,
    ...(identity.owner ? { owner: identity.owner } : {}),
    extra: {
      plane: { origin: origin.origin, slug, androidPush: !!process.env.GOOGLE_SERVICES_JSON },
      ...(identity.projectId ? { eas: { projectId: identity.projectId } } : {}),
    },
    ios: {
      ...config.ios,
      ...(build ? { buildNumber: build } : {}),
      infoPlist: { ...config.ios?.infoPlist, CFBundleDisplayName: displayName },
      bundleIdentifier: identifier,
      associatedDomains: ["applinks:" + origin.hostname],
    },
    android: {
      ...config.android,
      ...(build ? { versionCode: Number(build) } : {}),
      package: identifier,
      ...(process.env.GOOGLE_SERVICES_JSON ? { googleServicesFile: process.env.GOOGLE_SERVICES_JSON } : {}),
      intentFilters: [
        {
          action: "VIEW",
          autoVerify: true,
          data: [
            ...["people/", "projects/", "browse/"].map((route) => ({
              host: origin.hostname,
              scheme: "https",
              pathPrefix: "/" + slug + "/" + route,
            })),
            ...["people/", "projects/", "browse/"].map((route) => ({
              host: origin.hostname,
              scheme: "https",
              pathPrefix: "/" + route,
            })),
          ],
          category: ["BROWSABLE", "DEFAULT"],
        },
      ],
    },
  };
};
