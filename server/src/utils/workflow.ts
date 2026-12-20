import { type FrameleafEventTrigger, NEWER_PHOTO_TRIGGERS, WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { WorkflowType } from 'src/enum.js';
import { PluginMethodSearchResponse } from 'src/repositories/plugin.repository.js';
import { FRAMELEAF_EVENTS, isFrameleafEventTrigger } from 'src/utils/workflow-event.js';

export const triggerMap: Record<WorkflowTrigger, WorkflowType[]> = {
  [WorkflowTrigger.AssetCreate]: [WorkflowType.AssetV1],
  [WorkflowTrigger.AssetChanged]: [WorkflowType.AssetV1],
  [WorkflowTrigger.Schedule]: [WorkflowType.AssetV1],
  [WorkflowTrigger.AssetMetadataExtraction]: [WorkflowType.AssetV1],
  [WorkflowTrigger.AssetTagged]: [WorkflowType.AssetV1],
  [WorkflowTrigger.StudioExportCompleted]: [WorkflowType.EventV1],
  [WorkflowTrigger.CloudBackupCompleted]: [WorkflowType.EventV1],
  [WorkflowTrigger.CloudBackupFailed]: [WorkflowType.EventV1],
  [WorkflowTrigger.ClientsGalleryApproved]: [WorkflowType.EventV1],
  [WorkflowTrigger.CloudJobCompleted]: [WorkflowType.EventV1],
  [WorkflowTrigger.PersonNamed]: [WorkflowType.AssetV1],
  [WorkflowTrigger.AssetFavorited]: [WorkflowType.AssetV1],
  [WorkflowTrigger.AssetAddedToAlbum]: [WorkflowType.AssetV1],
};

const IMPLIED_COMPATIBILITY: Record<WorkflowType, WorkflowType[]> = {
  [WorkflowType.AssetV1]: [],
  [WorkflowType.EventV1]: [],
};

const NEWER_PHOTO_TRIGGER_SET: ReadonlySet<string> = new Set(NEWER_PHOTO_TRIGGERS);
const PLUGIN_METHOD_PATTERN = /^(?<name>[^@#\s]+)(?:@(?<version>[^#\s]*))?#(?<method>[^@#\s]+)$/;

type PublishedPhotoTrigger = Exclude<WorkflowTrigger, FrameleafEventTrigger | (typeof NEWER_PHOTO_TRIGGERS)[number]>;

export const getWorkflowTriggers = () =>
  Object.entries(triggerMap)
    .filter(([trigger]) => !isFrameleafEventTrigger(trigger) && !NEWER_PHOTO_TRIGGER_SET.has(trigger))
    .map(([trigger, types]) => ({
      trigger: trigger as PublishedPhotoTrigger,
      types,
    }));

export const getNewerPhotoTriggers = () =>
  NEWER_PHOTO_TRIGGERS.map((trigger) => ({ trigger, types: triggerMap[trigger] }));

export const getFrameleafEventTriggers = () =>
  Object.keys(triggerMap)
    .filter((trigger) => isFrameleafEventTrigger(trigger))
    .map((trigger) => ({ trigger, event: FRAMELEAF_EVENTS[trigger as FrameleafEventTrigger].event }));

const expandCompatibleTypes = (rootType: WorkflowType): WorkflowType[] => {
  const expanded: WorkflowType[] = [rootType];
  for (const childType of IMPLIED_COMPATIBILITY[rootType]) {
    expanded.push(...expandCompatibleTypes(childType));
  }
  return expanded;
};

export const isMethodCompatible = (pluginMethod: { types: WorkflowType[] }, trigger: WorkflowTrigger): boolean => {
  const acceptedTypes = new Set(triggerMap[trigger]);
  for (const declaredType of pluginMethod.types) {
    for (const impliedType of expandCompatibleTypes(declaredType)) {
      if (acceptedTypes.has(impliedType)) {
        return true;
      }
    }
  }
  return false;
};

export const parseMethodString = (method: string) => {
  const match = PLUGIN_METHOD_PATTERN.exec(method);
  if (!match) {
    return;
  }

  return {
    pluginName: match.groups?.name,
    version: match.groups?.version,
    methodName: match.groups?.method,
  };
};

export const resolveMethod = (methods: PluginMethodSearchResponse[], method: string) => {
  const parsed = parseMethodString(method);
  if (!parsed) {
    return;
  }

  return methods.find(
    (candidate) => candidate.pluginName === parsed.pluginName && candidate.name === parsed.methodName,
  );
};

export const asPluginKey = (method: { pluginName: string; name: string }): string =>
  `${method.pluginName}#${method.name}`;
