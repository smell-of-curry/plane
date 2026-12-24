# Following the installed BETA build

The existing QA worker checks active reviews every two minutes. A project operator can enable tracking for a shared BETA review that already has a verified pair of source links and a prepared checklist. Keep the original BEH and RES merge SHAs as the starting point. Set `follow_main` to true on that review under `TEAM_QA_PROJECTS`. Fixed reviews and ordinary PR servers keep their existing rules.

Use the same settings on the API and all workers. An example project entry follows. Replace the placeholders with full Git SHAs, the review UUID and the exact signatures of the approved active checks.

```json
{
  "owner": "team",
  "repositories": {"beh": "behavior", "res": "resources", "data": "content", "showdown": "engine"},
  "beta_reviews": {
    "review-uuid": {"beh": "initial-beh-merge", "res": "initial-res-merge", "follow_main": true}
  },
  "beta_policy": {
    "areas": {
      "roles": ["beh:src/server/roles/*", "data:ranks.json"],
      "joining": ["beh:src/server/join.ts"],
      "store": ["res:ui/shop/*", "data:shops/*"],
      "combat": ["pin:showdown", "pin:archive_integrity"]
    },
    "checks": {
      "signature-of-staff-join-check": ["roles", "joining"],
      "signature-of-purchase-check": ["store"]
    },
    "ignore": ["beh:tests/*", "*:docs/*"]
  }
}
```

The worker accepts only one running BETA, both branches on main, a timestamp with time zone, resolved installed revisions, matching same-repository merges into main and verified dependency pins. An unchanged deployment can refresh run details without changing the checklist. A later deployment can be a rollback. Older observations cannot replace a newer deployment. A stale claim cannot submit to the new build.

The comparison walks both installed Git trees, including changes between skipped deployments. A data submodule update compares the corresponding content trees. The optional PR file list in the UI is not used to decide coverage. Path matching uses case-sensitive shell patterns against `beh:`, `res:` and `data:` paths, plus `pin:` and `build:` changes. An asterisk may span directories. Every matching area contributes. Reserve exclusions for files known to have no runtime effect.

For a shared file, `beta_policy.sections` can map its exact prefixed path to an object with `area` and a list of `ranges` containing literal `start` and `end` strings. A narrower area applies only if both versions have unique ordered delimiters and identical bytes everywhere outside them. Otherwise the entire file is evaluated.

Unchanged checks retain attributable, device-matched human passes with the original evidence and date. The worker creates no new human submissions or approvals. It inherits active instructions once, skips retired checks, and targets invitations to affected testers. The build records the previous build ID, changed areas and retest signatures. Unknown paths or missing coverage for a pass go to a lead before new claims. When adding or revising a check, update the signature map. Incomplete comparisons and unavailable sources leave history intact for a later poll. If tracking is disabled after advancing, explicitly pin the desired verified pair before continuing under the fixed policy.
