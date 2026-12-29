import { getAssetInfo, type AssetResponseDto } from '@frameleaf/sdk';
import type { ZoomImageWheelState } from '@zoom-image/core';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { userPreferencesManager } from '$lib/managers/user-preferences-manager.svelte';
import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';
import type { ImageLoaderStatus } from '$lib/utils/adaptive-image-loader.svelte';
import { canCopyImageToClipboard } from '$lib/utils/asset-utils';
import { BaseEventManager } from '$lib/utils/base-event-manager.svelte';
import type { AssetGridRouteSearchParams } from '$lib/utils/navigation';

export interface Faces {
  id: string;
  imageHeight: number;
  imageWidth: number;
  boundingBoxX1: number;
  boundingBoxX2: number;
  boundingBoxY1: number;
  boundingBoxY2: number;
}

export type Events = {
  Zoom: [];
  ZoomChange: [ZoomImageWheelState];
  Copy: [];
};

/** Quartic ease-out without overshoot to match `--fl-snappy`. */
const easeOutQuart = (progress: number): number => 1 - (1 - progress) ** 4;

const initialZoomState = (): ZoomImageWheelState => ({
  currentRotation: 0,
  currentZoom: 1,
  enable: true,
  currentPositionX: 0,
  currentPositionY: 0,
});

class AssetViewerManager extends BaseEventManager<Events> {
  #zoom = $state<ZoomImageWheelState>(initialZoomState());
  #rafId: number | null = null;
  #loadSeq = 0;

  imgRef = $state<HTMLImageElement | undefined>();
  imageLoaderStatus = $state<ImageLoaderStatus | undefined>();
  isShowActivityPanel = $state(false);
  isPlayingMotionPhoto = $state(false);
  isShowEditor = $state(false);
  /** Info opened by itself for this visit to the viewer (from Work); what the person last chose is not changed. */
  #detailPanelForNow = $state<boolean>();
  gridScrollTarget = $state<AssetGridRouteSearchParams | null | undefined>();
  /**
   * V-15 / FL-1051: identifies a detail-panel field (`tags` or video `chapters`) that should receive
   * focus once rendered; the target control clears this after focusing.
   */
  focusRequest = $state<'tags' | 'chapters' | null>(null);

  /** FL-35: true when the user opts to view a panorama flattened instead of inside the photo-sphere viewer. */
  #panoramaFlattened = $state(false);
  #faceEditMode = $state(false);
  #currentAsset = $state<AssetResponseDto>();
  #viewerOpen = $state(false);
  #highlightedFaces = $state<Faces[]>([]);
  #showingHiddenPeople = $state(false);

  #imageLoading = $derived.by(() => {
    const quality = this.imageLoaderStatus?.quality;
    if (!quality || this.imageLoaderStatus?.hasError) {
      return false;
    }

    const baseReady = quality.preview === 'success' || quality.original === 'success';
    const awaitingZoomedOriginal = this.zoom > 1 && quality.original !== 'success';
    return !baseReady || awaitingZoomedOriginal;
  });

  get asset(): AssetResponseDto | undefined {
    return this.#currentAsset;
  }

  get isViewing(): boolean {
    return this.#viewerOpen;
  }

  get isImageLoading(): boolean {
    return this.#imageLoading;
  }

  get isShowDetailPanel(): boolean {
    return this.#detailPanelForNow ?? userPreferencesManager.showDetailPanel;
  }

  get isShowAssetPath(): boolean {
    return userPreferencesManager.showAssetPath;
  }

  get isFaceEditMode(): boolean {
    return this.#faceEditMode;
  }

  get isPanoramaFlattened(): boolean {
    return this.#panoramaFlattened;
  }

  get highlightedFaces(): Faces[] {
    return this.#highlightedFaces;
  }

  get isShowingHiddenPeople(): boolean {
    return this.#showingHiddenPeople;
  }

  get zoomState(): ZoomImageWheelState {
    return this.#zoom;
  }

  set zoomState(nextState: ZoomImageWheelState) {
    this.#zoom = nextState;
    this.emit('ZoomChange', nextState);
  }

  get zoom(): number {
    return this.#zoom.currentZoom;
  }

  set zoom(level: number) {
    this.cancelZoomAnimation();
    this.zoomState = { ...this.#zoom, currentZoom: level };
  }

  canZoomIn(): boolean {
    return this.hasListeners('Zoom') && this.zoom <= 1;
  }

  canZoomOut(): boolean {
    return this.hasListeners('Zoom') && this.zoom > 1;
  }

  canCopyImage(): boolean {
    return canCopyImageToClipboard() && Boolean(this.imgRef);
  }

  onZoomChange(nextState: ZoomImageWheelState): void {
    // Update internal state directly without re-emitting ZoomChange to avoid feedback loops.
    this.#zoom = nextState;
  }

  cancelZoomAnimation(): void {
    if (this.#rafId === null) {
      return;
    }

    cancelAnimationFrame(this.#rafId);
    this.#rafId = null;
  }

  animatedZoom(targetZoom: number, duration = 300): void {
    this.cancelZoomAnimation();

    if (mediaQueryManager.reducedMotion) {
      this.zoomState = { ...this.#zoom, currentZoom: targetZoom };
      return;
    }

    const initialZoom = this.#zoom.currentZoom;
    const deltaZoom = targetZoom - initialZoom;
    const startedAt = performance.now();

    const step = (now: number) => {
      const progress = Math.min((now - startedAt) / duration, 1);
      const nextZoom = initialZoom + deltaZoom * easeOutQuart(progress);
      this.zoomState = { ...this.#zoom, currentZoom: nextZoom };

      this.#rafId = progress < 1 ? requestAnimationFrame(step) : null;
    };

    this.#rafId = requestAnimationFrame(step);
  }

  resetZoomState(): void {
    this.cancelZoomAnimation();
    this.zoomState = initialZoomState();
  }

  toggleActivityPanel(): void {
    this.closeDetailPanel();
    this.isShowActivityPanel = !this.isShowActivityPanel;
  }

  closeActivityPanel(): void {
    this.isShowActivityPanel = false;
  }

  toggleAssetPath(): void {
    userPreferencesManager.showAssetPath = !userPreferencesManager.showAssetPath;
  }

  toggleDetailPanel(): void {
    this.closeActivityPanel();
    if (this.#detailPanelForNow !== undefined) {
      this.#detailPanelForNow = !this.#detailPanelForNow;
      return;
    }
    userPreferencesManager.showDetailPanel = !userPreferencesManager.showDetailPanel;
  }

  closeDetailPanel(): void {
    if (this.#detailPanelForNow !== undefined) {
      this.#detailPanelForNow = false;
      return;
    }
    userPreferencesManager.showDetailPanel = false;
  }

  /** Opens Info until the viewer closes. */
  showDetailPanelForNow(): void {
    this.#detailPanelForNow = true;
  }

  /** Opens the detail panel and requests focus for a specific field (such as tags or chapters). */
  focusDetailField(field: 'tags' | 'chapters'): void {
    this.closeActivityPanel();
    if (this.#detailPanelForNow === undefined) {
      userPreferencesManager.showDetailPanel = true;
    } else {
      this.#detailPanelForNow = true;
    }
    this.focusRequest = field;
  }

  openEditor(): void {
    this.closeActivityPanel();
    this.isShowEditor = true;
  }

  closeEditor(): void {
    this.isShowEditor = false;
  }

  /** FL-38: toggles the face-tagging overlay inside the viewer. */
  toggleFaceEditMode(): void {
    this.#faceEditMode = !this.#faceEditMode;
  }

  openFaceEditMode(): void {
    this.#faceEditMode = true;
  }

  closeFaceEditMode(): void {
    this.#faceEditMode = false;
  }

  resetPanelState(): void {
    this.closeEditor();
    this.closeFaceEditMode();
    this.resetPanoramaView();
  }

  togglePanoramaView(): void {
    this.#panoramaFlattened = !this.#panoramaFlattened;
  }

  resetPanoramaView(): void {
    this.#panoramaFlattened = false;
  }

  setHighlightedFaces(faces: Faces[]): void {
    this.#highlightedFaces = faces;
  }

  clearHighlightedFaces(): void {
    this.#highlightedFaces = [];
  }

  toggleHiddenPeople(): void {
    this.#showingHiddenPeople = !this.#showingHiddenPeople;
  }

  hideHiddenPeople(): void {
    this.#showingHiddenPeople = false;
  }

  setAsset(asset: AssetResponseDto): void {
    this.#loadSeq += 1;
    this.#currentAsset = asset;
    this.#viewerOpen = true;
  }

  async setAssetId(
    id: string,
    options: { isCurrent?: () => boolean; onSet?: () => void } = {},
  ): Promise<AssetResponseDto> {
    const seq = ++this.#loadSeq;
    const isCurrentSession = authManager.captureSession();
    const asset = await getAssetInfo({ ...authManager.params, id });

    const stillCurrent = seq === this.#loadSeq && isCurrentSession() && (!options.isCurrent || options.isCurrent());
    if (stillCurrent) {
      this.setAsset(asset);
      options.onSet?.();
    }

    return asset;
  }

  showAssetViewer(show: boolean): void {
    if (!show) {
      this.#loadSeq += 1;
      this.#detailPanelForNow = undefined;
    }
    this.#viewerOpen = show;
  }
}

export const assetViewerManager = new AssetViewerManager();
