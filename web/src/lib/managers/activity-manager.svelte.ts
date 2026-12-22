import {
  createActivity,
  deleteActivity,
  getActivities,
  getActivityStatistics,
  ReactionLevel,
  ReactionType,
  type ActivityCreateDto,
  type ActivityResponseDto,
} from '@frameleaf/sdk';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handlePromiseError } from '$lib/utils';
import { handleError } from '$lib/utils/handle-error';

type ActivitySnapshot = {
  activities: ActivityResponseDto[];
  commentCount: number;
  likeCount: number;
  isLiked: ActivityResponseDto | null;
};

const buildCacheKey = (albumId: string, assetId?: string): string => `${albumId}:${assetId ?? ''}`;

class ActivityManager {
  #albumId = $state<string | undefined>();
  #assetId = $state<string | undefined>();
  #activities = $state<ActivityResponseDto[]>([]);
  #commentCount = $state(0);
  #likeCount = $state(0);
  #isLiked = $state<ActivityResponseDto | null>(null);

  isLoading = $state(false);

  #cache = new Map<string, ActivitySnapshot>();
  #viewSeq = 0;
  #viewFailed = false;
  #viewLoad?: Promise<void>;
  #viewPending = false;
  #refreshSeq = 0;
  #sessionGuard?: () => boolean;

  constructor() {
    eventManager.on({
      AuthLogout: () => {
        this.reset();
        this.#cache.clear();
        this.#sessionGuard = undefined;
      },
    });
  }

  get assetId(): string | undefined {
    return this.#assetId;
  }

  get activities(): ActivityResponseDto[] {
    return this.#activities;
  }

  get commentCount(): number {
    return this.#commentCount;
  }

  get likeCount(): number {
    return this.#likeCount;
  }

  get isLiked(): ActivityResponseDto | null {
    return this.#isLiked;
  }

  async init(albumId: string, assetId?: string): Promise<void> {
    this.#syncSession();

    const key = buildCacheKey(albumId, assetId);
    const sameTarget = albumId === this.#albumId && assetId === this.#assetId;
    if (sameTarget && !this.#viewFailed && (this.#viewPending || this.#cache.has(key))) {
      await this.#viewLoad;
      return;
    }

    this.#viewSeq += 1;
    this.#albumId = albumId;
    this.#assetId = assetId;
    this.#viewFailed = false;
    this.#viewPending = true;

    const isCurrentView = this.#captureViewGuard();
    this.#viewLoad = this.refreshActivities(albumId, assetId)
      .catch((error: unknown) => {
        if (isCurrentView()) {
          this.#viewFailed = true;
          handleError(error, get(t)('errors.unable_to_get_comments_number'));
        }
      })
      .finally(() => {
        if (isCurrentView()) {
          this.#viewPending = false;
        }
      });

    await this.#viewLoad;
  }

  async addActivity(dto: ActivityCreateDto): Promise<ActivityResponseDto | undefined> {
    this.#syncSession();
    if (this.#albumId === undefined) {
      return undefined;
    }

    const albumId = this.#albumId;
    const assetId = this.#assetId;
    const isCurrentSession = authManager.captureSession();
    const isCurrentView = this.#captureViewGuard();

    const created = await createActivity({ activityCreateDto: dto }).catch((error: unknown) => {
      if (isCurrentView()) {
        throw error;
      }
      return undefined;
    });

    if (created && isCurrentSession()) {
      this.#dropCacheFor(albumId, assetId);
    }

    if (!created || !isCurrentView()) {
      return undefined;
    }

    this.#activities = [...this.#activities, created];
    if (created.type === ReactionType.Comment) {
      this.#commentCount += 1;
    } else if (created.type === ReactionType.Like) {
      this.#likeCount += 1;
    }

    handlePromiseError(this.refreshActivities(albumId, assetId));
    return created;
  }

  /** True once the server has deleted it; false when it was not, for a view that is no longer open. */
  async deleteActivity(activity: ActivityResponseDto, _?: number): Promise<boolean> {
    this.#syncSession();
    if (!this.#albumId) {
      return false;
    }

    const albumId = this.#albumId;
    const assetId = this.#assetId;
    const isCurrentSession = authManager.captureSession();
    const isCurrentView = this.#captureViewGuard();

    try {
      await deleteActivity({ id: activity.id });
    } catch (error) {
      if (isCurrentView()) {
        throw error;
      }
      return false;
    }

    if (isCurrentSession()) {
      this.#dropCacheFor(albumId, assetId);
    }

    if (!isCurrentView()) {
      return true;
    }

    this.#activities = this.#activities.filter(({ id }) => id !== activity.id);
    if (activity.type === ReactionType.Comment) {
      this.#commentCount -= 1;
    } else if (activity.type === ReactionType.Like) {
      this.#likeCount -= 1;
    }

    handlePromiseError(this.refreshActivities(albumId, assetId));
    return true;
  }

  async toggleLike(): Promise<void> {
    this.#syncSession();
    if (!this.#albumId) {
      return;
    }

    const isCurrentView = this.#captureViewGuard();
    if (this.#isLiked) {
      await this.deleteActivity(this.#isLiked);
      if (isCurrentView()) {
        this.#isLiked = null;
      }
      return;
    }

    const created = await this.addActivity({
      albumId: this.#albumId,
      assetId: this.#assetId,
      type: ReactionType.Like,
    });
    if (isCurrentView()) {
      this.#isLiked = created ?? null;
    }
  }

  async refreshActivities(albumId: string, assetId?: string): Promise<void> {
    this.#syncSession();
    const refreshSeq = ++this.#refreshSeq;
    const isCurrentView = this.#captureViewGuard();
    const isCurrent = () => refreshSeq === this.#refreshSeq && isCurrentView();

    this.isLoading = true;
    try {
      const key = buildCacheKey(albumId, assetId);
      let snapshot = this.#cache.get(key);

      if (!snapshot) {
        const userId = authManager.user.id;
        const [activities, [liked], { comments, likes }] = await Promise.all([
          getActivities({ albumId, assetId }),
          getActivities({
            albumId,
            assetId,
            userId,
            $type: ReactionType.Like,
            level: assetId ? undefined : ReactionLevel.Album,
          }),
          getActivityStatistics({ albumId, assetId }),
        ]);

        if (!isCurrent()) {
          return;
        }

        snapshot = {
          activities,
          commentCount: comments,
          likeCount: likes,
          isLiked: liked ?? null,
        };
        this.#cache.set(key, snapshot);
      }

      this.#activities = snapshot.activities;
      this.#commentCount = snapshot.commentCount;
      this.#likeCount = snapshot.likeCount;
      this.#isLiked = snapshot.isLiked;
    } catch (error) {
      if (isCurrent()) {
        throw error;
      }
    } finally {
      if (isCurrent()) {
        this.isLoading = false;
      }
    }
  }

  reset(): void {
    this.#viewSeq += 1;
    this.#viewFailed = false;
    this.#viewLoad = undefined;
    this.#viewPending = false;
    this.#refreshSeq += 1;
    this.isLoading = false;
    this.#isLiked = null;
    this.#albumId = undefined;
    this.#assetId = undefined;
    this.#activities = [];
    this.#commentCount = 0;
    this.#likeCount = 0;
  }

  #syncSession(): void {
    if (!this.#sessionGuard?.()) {
      this.reset();
      this.#cache.clear();
      this.#sessionGuard = authManager.captureSession();
    }
  }

  #captureViewGuard(): () => boolean {
    const seq = this.#viewSeq;
    const isCurrentSession = authManager.captureSession();
    return () => seq === this.#viewSeq && isCurrentSession();
  }

  #dropCacheFor(albumId: string, assetId?: string): void {
    this.#cache.delete(buildCacheKey(albumId));
    this.#cache.delete(buildCacheKey(albumId, assetId));
  }
}

export const activityManager = new ActivityManager();
