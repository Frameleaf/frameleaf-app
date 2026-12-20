import { IncomingHttpHeaders } from 'node:http';
import { UAParser } from 'ua-parser-js';

const APP_UA_VERSION_PATTERN =
  /^(?:(?:frameleaf|immich)-(?:android|ios|unknown)\/|Immich_(?:Android|iOS|Unknown)_)(.+)$/;
const IOS_APP_UA_PATTERN = /^(?:(?:frameleaf|immich)-ios\/|Immich_iOS_)/;
const ANDROID_APP_UA_PATTERN = /^(?:(?:frameleaf|immich)-android\/|Immich_Android_)/;

const BASE64_SHA1_LENGTH = 28;
const BASE64_SHA256_LENGTH = 44;

export const fromChecksum = (checksum: string): Buffer => {
  const encoding =
    checksum.length === BASE64_SHA1_LENGTH || checksum.length === BASE64_SHA256_LENGTH ? 'base64' : 'hex';
  return Buffer.from(checksum, encoding);
};

export const fromMaybeArray = <T>(param: T | T[]): T => (Array.isArray(param) ? param[0] : param);

export const getAppVersionFromUA = (ua: string): string | null => APP_UA_VERSION_PATTERN.exec(ua)?.[1] ?? null;

const resolveMobileOsFamily = (rawUserAgent: string, parsedOsName: string | undefined): string | undefined => {
  if (IOS_APP_UA_PATTERN.test(rawUserAgent)) {
    return 'iOS';
  }
  if (ANDROID_APP_UA_PATTERN.test(rawUserAgent)) {
    return 'Android';
  }
  return parsedOsName;
};

export const getUserAgentDetails = (headers: IncomingHttpHeaders) => {
  const rawAgent = headers['user-agent'] ?? '';
  const parsed = UAParser(rawAgent);
  const appVersion = getAppVersionFromUA(rawAgent);

  return {
    deviceType: parsed.browser.name || parsed.device.type || (headers['devicemodel'] as string) || '',
    deviceOS: parsed.os.name || (headers['devicetype'] as string) || '',
    appVersion,
    browserFamily: parsed.browser.name,
    deviceOSFamily: resolveMobileOsFamily(rawAgent, parsed.os.name),
  };
};
