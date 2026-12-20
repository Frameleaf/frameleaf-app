import { getAssetStatistics, getMyUser, getServerVersion, getSupportedMediaTypes, Permission } from '@frameleaf/sdk';
import { authenticate, type BaseOptions, requirePermissions } from 'src/utils.js';

export const serverInfo = async (options: BaseOptions): Promise<void> => {
  const { url } = await authenticate(options);
  await requirePermissions([Permission.ServerAbout, Permission.AssetStatistics, Permission.UserRead]);

  const [versionInfo, mediaTypes, stats, userInfo] = await Promise.all([
    getServerVersion(),
    getSupportedMediaTypes(),
    getAssetStatistics({}),
    getMyUser(),
  ]);

  const imageExtensions = mediaTypes.image.map((ext) => ext.replace('.', ''));
  const videoExtensions = mediaTypes.video.map((ext) => ext.replace('.', ''));

  const lines = [
    `Server Info (via ${userInfo.email})`,
    `  Url: ${url}`,
    `  Version: ${versionInfo.major}.${versionInfo.minor}.${versionInfo.patch}`,
    '  Formats:',
    `    Images: ${imageExtensions}`,
    `    Videos: ${videoExtensions}`,
    '  Statistics:',
    `    Images: ${stats.images}`,
    `    Videos: ${stats.videos}`,
    `    Total: ${stats.total}`,
  ];

  console.log(lines.join('\n'));
};
