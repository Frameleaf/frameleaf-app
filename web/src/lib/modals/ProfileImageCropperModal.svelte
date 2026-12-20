<script lang="ts">
  import { createProfileImage, type AssetResponseDto } from '@frameleaf/sdk';
  import { FormModal, toastManager } from '@frameleaf/ui';
  import domtoimage from 'dom-to-image';
  import { t } from 'svelte-i18n';
  import PhotoViewer from '../components/asset-viewer/PhotoViewer.svelte';
  import { hasTransparentPixels } from './profile-image';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';

  interface Props {
    asset: AssetResponseDto;
    onClose: () => void;
  }

  let { asset, onClose }: Props = $props();

  let cropContainer = $state<HTMLDivElement | undefined>();
  let unmounted = false;

  $effect(() => () => {
    unmounted = true;
  });

  $effect(() => {
    if (cropContainer) {
      cropContainer.style.width = '100%';
    }
  });

  const handleSubmit = async () => {
    if (!cropContainer) {
      return;
    }

    const targetAssetId = asset.id;
    const isSameSession = authManager.captureSession();
    const isStillActive = () => !unmounted && asset.id === targetAssetId && isSameSession();

    try {
      const renderedBlob = await domtoimage.toBlob(cropContainer, {
        width: cropContainer.offsetWidth,
        height: cropContainer.offsetHeight,
      });
      if (!isStillActive()) {
        return;
      }

      const containsTransparency = await hasTransparentPixels(renderedBlob);
      if (!isStillActive()) {
        return;
      }

      if (containsTransparency) {
        toastManager.danger($t('errors.profile_picture_transparent_pixels'));
        return;
      }

      const uploadFile = new File([renderedBlob], 'profile-picture.png', { type: 'image/png' });
      // Associate the source asset ID so profile imagery can be refreshed if the asset is locked later.
      await createProfileImage({ createProfileImageDto: { file: uploadFile, assetId: targetAssetId } });
      if (!isStillActive()) {
        return;
      }

      toastManager.primary($t('profile_picture_set'));
      await authManager.refresh();

      if (isStillActive()) {
        onClose();
      }
    } catch (error) {
      if (isStillActive()) {
        handleError(error, $t('errors.unable_to_set_profile_picture'));
      }
    }
  };
</script>

<FormModal size="small" title={$t('set_profile_picture')} {onClose} onSubmit={handleSubmit}>
  <div class="flex place-items-center items-center justify-center">
    <div class="relative flex aspect-square w-62.5 overflow-hidden rounded-full border-4 border-primary bg-primary-400">
      <PhotoViewer bind:element={cropContainer} cursor={{ current: asset }} />
    </div>
  </div>
</FormModal>
