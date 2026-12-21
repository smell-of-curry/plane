/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useMemo } from "react";
import {
  Link as RouterLink,
  useLocation as useRouterLocation,
  useNavigate as useRouterNavigate,
  useParams as useRouterParams,
} from "react-router";
import type { LinkProps, NavigateFunction, NavigateOptions, To } from "react-router";
import {
  publicWorkspaceUrl,
  scopedWorkspacePath,
  singleWorkspaceSlug,
  workspaceParams,
  workspacePath,
} from "@plane/utils";

const canonical = (to: To): To => {
  if (typeof to === "string") return publicWorkspaceUrl(to);
  return to.pathname ? { ...to, pathname: publicWorkspaceUrl(to.pathname) } : to;
};

export function Link({ to, ...props }: LinkProps) {
  return <RouterLink {...props} to={canonical(to)} />;
}

export function useNavigate(): NavigateFunction {
  const navigate = useRouterNavigate();
  return useMemo(
    () => (to: To | number, options?: NavigateOptions) =>
      typeof to === "number" ? navigate(to) : navigate(canonical(to), options),
    [navigate]
  );
}

export function useLocation() {
  const location = useRouterLocation();
  return useMemo(() => {
    if (!singleWorkspaceSlug) return location;
    return { ...location, pathname: scopedWorkspacePath(location.pathname) };
  }, [location]);
}

export function useParams() {
  const params = useRouterParams();
  const { pathname } = useRouterLocation();
  return useMemo(
    () => (singleWorkspaceSlug && workspacePath(pathname) ? workspaceParams(params) : params),
    [params, pathname]
  );
}
