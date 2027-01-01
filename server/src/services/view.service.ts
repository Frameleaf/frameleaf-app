import { Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetResponseDto, mapAsset } from 'src/dtos/asset-response.dto.js';
import { FolderSummaryResponseDto } from 'src/dtos/view.dto.js';
import { costReusedRead } from 'src/queue/coalesced-task.js';
import { BaseService } from 'src/services/base.service.js';
import { asDateTimeString } from 'src/utils/date.js';
import { getHiddenContentQueryOptions, markHiddenByRules } from 'src/utils/hidden-content.js';

interface FolderPageParams {
  take?: number;
  after?: string;
}

const toFolderPage = ({ take, after }: FolderPageParams) => (take === undefined ? undefined : { take, after });

@Injectable()
export class ViewService extends BaseService {
  private readonly folderSummaryReads = costReusedRead(
    async ({ userId, visibility }: { userId: string; visibility: ReturnType<typeof getHiddenContentQueryOptions> }) => {
      const snapshot = await this.assetRepository.currentSnapshot?.();
      const summaries = await this.viewRepository.getFolderSummary(userId, visibility);
      const result = summaries.map(({ startDate, endDate, ...rest }) => ({
        ...rest,
        startDate: asDateTimeString(startDate),
        endDate: asDateTimeString(endDate),
      }));
      return { result, snapshot };
    },
    {
      minCostMs: 100,
      current: async ({ snapshot }) =>
        Boolean(snapshot && (await this.assetRepository.timelineUnchangedSince?.(snapshot))),
    },
  );

  getUniqueOriginalPaths(auth: AuthDto): Promise<string[]> {
    const visibility = getHiddenContentQueryOptions(auth);
    return this.viewRepository.getUniqueOriginalPaths(auth.user.id, visibility);
  }

  /** Lists folder items sorted by filename; supports cursor paging when `take` is specified. */
  async getAssetsByOriginalPath(
    auth: AuthDto,
    path: string,
    { take, after }: FolderPageParams = {},
  ): Promise<AssetResponseDto[]> {
    const visibility = getHiddenContentQueryOptions(auth);
    const rows = await this.viewRepository.getAssetsByOriginalPath(
      auth.user.id,
      path,
      visibility,
      toFolderPage({ take, after }),
    );
    const items = rows.map((row) => mapAsset(row, { auth }));
    await markHiddenByRules(auth, items, (ids, query) => this.assetRepository.getHiddenContentAssetIds(ids, query));
    return items;
  }

  /** Summarizes direct asset counts, sizes, covers, and date ranges per visible folder. */
  async getFolderSummary(auth: AuthDto): Promise<FolderSummaryResponseDto[]> {
    const visibility = getHiddenContentQueryOptions(auth);
    const { result } = await this.folderSummaryReads({ userId: auth.user.id, visibility });
    return result;
  }
}
