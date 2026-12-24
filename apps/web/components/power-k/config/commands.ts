/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

// local imports
import type { TPowerKCommandConfig } from "../core/types";
// Command hooks only. The context-based barrel re-exports page UI and would keep
// the PowerK modal tree in the signed-in shell even after the modal is lazy.
import { usePowerKCycleContextBasedActions } from "../ui/pages/context-based/cycle/commands";
import { usePowerKModuleContextBasedActions } from "../ui/pages/context-based/module/commands";
import { usePowerKPageContextBasedActions } from "../ui/pages/context-based/page/commands";
import { usePowerKWorkItemContextBasedCommands } from "../ui/pages/context-based/work-item/commands";
import { usePowerKAccountCommands } from "./account-commands";
import { usePowerKCreationCommands } from "./creation/root";
import { usePowerKHelpCommands } from "./help-commands";
import { usePowerKMiscellaneousCommands } from "./miscellaneous-commands";
import { usePowerKNavigationCommands } from "./navigation/root";
import { usePowerKPreferencesCommands } from "./preferences-commands";

export const useProjectsAppPowerKCommands = (): TPowerKCommandConfig[] => {
  const navigationCommands = usePowerKNavigationCommands();
  const creationCommands = usePowerKCreationCommands();
  const contextualCommands = [
    ...usePowerKWorkItemContextBasedCommands(),
    ...usePowerKCycleContextBasedActions(),
    ...usePowerKModuleContextBasedActions(),
    ...usePowerKPageContextBasedActions(),
  ];
  const accountCommands = usePowerKAccountCommands();
  const miscellaneousCommands = usePowerKMiscellaneousCommands();
  const preferencesCommands = usePowerKPreferencesCommands();
  const helpCommands = usePowerKHelpCommands();

  return [
    ...navigationCommands,
    ...creationCommands,
    ...contextualCommands,
    ...accountCommands,
    ...miscellaneousCommands,
    ...preferencesCommands,
    ...helpCommands,
  ];
};
