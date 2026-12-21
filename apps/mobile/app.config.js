// Each deployment supplies its own public runtime identity in an excluded build staging directory.
const fs = require("node:fs");
const path = require("node:path");

module.exports = ({ config }) => {
  const filename = path.join(__dirname, "app.private.json");
  const identity = fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename, "utf8")) : {};
  if (process.env.EAS_BUILD && (!identity.projectId || !identity.origin || !identity.identifier)) {
    throw Error("Configure the Plane app identity before building.");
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
  // Xcode's target must be identical for the upload CLI and the build service.
  // Their config plugins differ in how they transliterate non-ASCII names.
  const displayName = identity.name || config.name;
  const targetName =
    displayName
      .normalize("NFKD")
      .replace(/[^a-zA-Z0-9 ]/g, "")
      .trim() || config.name;
  return {
    ...config,
    name: process.env.EAS_BUILD_PLATFORM === "android" ? displayName : targetName,
    slug: identity.slug || config.slug,
    scheme: identity.scheme || config.scheme,
    ...(identity.owner ? { owner: identity.owner } : {}),
    extra: {
      plane: { origin: origin.origin, slug, androidPush: !!process.env.GOOGLE_SERVICES_JSON },
      ...(identity.projectId ? { eas: { projectId: identity.projectId } } : {}),
    },
    ios: {
      ...config.ios,
      infoPlist: { ...config.ios?.infoPlist, CFBundleDisplayName: displayName },
      bundleIdentifier: identifier,
      associatedDomains: ["applinks:" + origin.hostname],
    },
    android: {
      ...config.android,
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
