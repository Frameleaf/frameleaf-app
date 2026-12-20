import type { AssetResponseDto, PersonResponseDto, StackResponseDto } from '@frameleaf/sdk';
import type { AssetAction } from '$lib/constants';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';

type SingleAssetPayload = { asset: TimelineAsset };

type ActionPayloadMap = {
  [AssetAction.ARCHIVE]: SingleAssetPayload;
  [AssetAction.UNARCHIVE]: SingleAssetPayload;
  [AssetAction.TRASH]: SingleAssetPayload;
  [AssetAction.DELETE]: SingleAssetPayload;
  [AssetAction.RESTORE]: SingleAssetPayload;
  [AssetAction.STACK]: { stack: StackResponseDto };
  [AssetAction.UNSTACK]: { assets: TimelineAsset[] };
  [AssetAction.SET_STACK_PRIMARY_ASSET]: { stack: StackResponseDto };
  [AssetAction.REMOVE_ASSET_FROM_STACK]: { stack: StackResponseDto | null; asset: AssetResponseDto };
  [AssetAction.SET_VISIBILITY_LOCKED]: SingleAssetPayload;
  [AssetAction.SET_VISIBILITY_TIMELINE]: SingleAssetPayload;
  [AssetAction.SET_PERSON_FEATURED_PHOTO]: { asset: AssetResponseDto; person: PersonResponseDto };
  [AssetAction.RATING]: { asset: TimelineAsset; rating: number | null };
};

export type Action = {
  [Kind in AssetAction]: { type: Kind } & ActionPayloadMap[Kind];
}[AssetAction];

export type OnAction = (action: Action) => void;
export type PreAction = (action: Action) => void | Promise<void>;
