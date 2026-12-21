/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useState } from "react";
import { Controller, useForm } from "react-hook-form";
// plane imports
import {
  DialogActions,
  DialogBody,
  DialogHeader,
  DialogHeading,
  DialogMain,
  DialogTitle,
} from "@makeplane/propel/components/dialog";
import { InputField } from "@makeplane/propel/components/input-field";
import { TextAreaField } from "@makeplane/propel/components/text-area-field";
import { ETabIndices } from "@plane/constants";
import { useTranslation } from "@plane/i18n";
import { DateRangeSelect } from "@plane/blocks/property-select";
import { Button } from "@makeplane/propel/components/button";
import { CalendarOutline } from "@makeplane/propel/icons";
import type { IModule } from "@plane/types";
import { getDate, renderFormattedPayloadDate, getTabIndex } from "@plane/utils";
// components
import { MemberSelect } from "@/components/dropdowns/member/member-select";
import { ProjectSelect } from "@/components/dropdowns/project/project-select";
import { ModuleStatusSelect } from "@/components/modules";
import { TemplatePicker } from "@/components/team-flow/template-picker";
import { templateProblem } from "@/components/team-flow/templates";
import type { TemplateDraft } from "@/components/team-flow/types";
// hooks
import { useUserProfile } from "@/hooks/store/user";
import { useUser } from "@/hooks/store/user/user-user";

type Props = {
  handleFormSubmit: (values: Partial<IModule> & { flow?: TemplateDraft }) => Promise<void>;
  handleClose: () => void;
  status: boolean;
  workspaceSlug: string;
  projectId: string;
  setActiveProject: React.Dispatch<React.SetStateAction<string | null>>;
  data?: IModule;
  isMobile?: boolean;
};

const defaultValues: Partial<IModule> = {
  name: "",
  description: "",
  status: "backlog",
  lead_id: null,
  member_ids: [],
};

export function ModuleForm(props: Props) {
  const {
    handleFormSubmit,
    handleClose,
    status,
    workspaceSlug,
    projectId,
    setActiveProject,
    data,
    isMobile = false,
  } = props;
  const [workflow, setWorkflow] = useState<TemplateDraft | null>(null);
  // store hooks
  const { projectsWithCreatePermissions } = useUser();
  const { data: userProfile } = useUserProfile();
  // form info
  const {
    formState: { errors, isSubmitting },
    handleSubmit,
    control,
    reset,
    watch,
    setValue,
  } = useForm<IModule>({
    defaultValues: {
      project_id: projectId,
      name: data?.name || "",
      description: data?.description || "",
      status: data?.status || "backlog",
      lead_id: data?.lead_id || null,
      member_ids: data?.member_ids || [],
    },
  });

  const { getIndex } = getTabIndex(ETabIndices.PROJECT_MODULE, isMobile);

  const { t } = useTranslation();

  const handleCreateUpdateModule = async (formData: Partial<IModule>) => {
    if (templateProblem(workflow)) return;
    // Keep the request ID and the user's edits intact if the network drops.
    await handleFormSubmit({ ...formData, project_id: projectId, ...(workflow ? { flow: workflow } : {}) });
  };

  useEffect(() => {
    reset({
      ...defaultValues,
      ...data,
    });
  }, [data, reset]);

  return (
    <form className="flex min-h-0 flex-1 flex-col" onSubmit={handleSubmit(handleCreateUpdateModule)}>
      <DialogMain>
        <DialogHeader>
          <div className="flex items-center gap-x-3">
            {!status && (
              <Controller
                control={control}
                name="project_id"
                render={({ field: { value, onChange } }) => (
                  <ProjectSelect
                    value={value || projectId}
                    onChange={(val) => {
                      if (!val) return;
                      if (projectId !== val) {
                        setWorkflow(null);
                        setValue("lead_id", null);
                        setValue("member_ids", []);
                      }
                      onChange(val);
                      setActiveProject(val);
                    }}
                    multiple={false}
                    variant="pill-sm"
                    filterOption={(id) => !!projectsWithCreatePermissions?.[id]}
                    tabIndex={getIndex("cover_image")}
                  />
                )}
              />
            )}
            <DialogHeading>
              <DialogTitle>
                {status ? t("common.update") : t("common.create")} {t("common.module").toLowerCase()}
              </DialogTitle>
            </DialogHeading>
          </div>
        </DialogHeader>
        <DialogBody tabIndex={0}>
          <div className="space-y-3">
            <div className="space-y-1">
              <Controller
                control={control}
                name="name"
                rules={{
                  required: t("title_is_required"),
                  maxLength: {
                    value: 255,
                    message: t("title_should_be_less_than_255_characters"),
                  },
                }}
                render={({ field: { value, onChange } }) => (
                  <InputField
                    size="xl"
                    orientation="vertical"
                    error={errors?.name?.message}
                    id="name"
                    name="name"
                    type="text"
                    value={value}
                    onChange={onChange}
                    placeholder={t("title")}
                    aria-label={t("title")}
                    tabIndex={getIndex("name")}
                    autoFocus
                  />
                )}
              />
            </div>
            <div>
              <Controller
                name="description"
                control={control}
                render={({ field: { value, onChange } }) => (
                  <TextAreaField
                    size="xl"
                    autoResize
                    maxRows={8}
                    error={errors?.description?.message}
                    id="description"
                    name="description"
                    value={value}
                    onChange={onChange}
                    placeholder={t("description")}
                    aria-label={t("description")}
                    tabIndex={getIndex("description")}
                  />
                )}
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Controller
                control={control}
                name="start_date"
                render={({ field: { value: startDateValue, onChange: onChangeStartDate } }) => (
                  <Controller
                    control={control}
                    name="target_date"
                    render={({ field: { value: endDateValue, onChange: onChangeEndDate } }) => (
                      <DateRangeSelect
                        variant="pill-sm"
                        className="max-w-none"
                        value={{
                          from: getDate(startDateValue) ?? null,
                          to: getDate(endDateValue) ?? null,
                        }}
                        onChange={(range) => {
                          onChangeStartDate(range.from ? renderFormattedPayloadDate(range.from) : null);
                          onChangeEndDate(range.to ? renderFormattedPayloadDate(range.to) : null);
                        }}
                        placeholder={`${t("start_date")} - ${t("end_date")}`}
                        icon={<CalendarOutline />}
                        weekStartsOn={userProfile?.start_of_the_week}
                        tabIndex={getIndex("date_range")}
                      />
                    )}
                  />
                )}
              />
              <ModuleStatusSelect control={control} error={errors.status} tabIndex={getIndex("status")} />
              <Controller
                control={control}
                name="lead_id"
                render={({ field: { value, onChange } }) => (
                  <MemberSelect
                    value={value}
                    onChange={onChange}
                    projectId={projectId}
                    multiple={false}
                    placeholder={t("lead")}
                    variant="pill-sm"
                    tabIndex={getIndex("lead")}
                  />
                )}
              />
              <Controller
                control={control}
                name="member_ids"
                render={({ field: { value, onChange } }) => (
                  <MemberSelect
                    value={value ?? []}
                    onChange={onChange}
                    projectId={projectId}
                    multiple
                    placeholder={t("members")}
                    variant={value?.length ? "avatar-group-sm" : "pill-sm"}
                    tabIndex={getIndex("member_ids")}
                  />
                )}
              />
            </div>
            {!status && (
              <TemplatePicker
                key={projectId}
                workspaceSlug={workspaceSlug}
                projectId={projectId}
                leadId={watch("lead_id") ?? null}
                draft={workflow}
                onChange={setWorkflow}
              />
            )}
          </div>
        </DialogBody>
      </DialogMain>
      <DialogActions>
        <Button
          variant="secondary"
          size="md"
          stretch="auto"
          onClick={handleClose}
          tabIndex={getIndex("cancel")}
          label={t("cancel")}
        />
        <Button
          variant="primary"
          size="md"
          stretch="auto"
          type="submit"
          disabled={!projectId || !!templateProblem(workflow)}
          loading={isSubmitting}
          tabIndex={getIndex("submit")}
          label={
            status
              ? isSubmitting
                ? t("updating")
                : t("project_module.update_module")
              : isSubmitting
                ? t("creating")
                : t("project_module.create_module")
          }
        />
      </DialogActions>
    </form>
  );
}
