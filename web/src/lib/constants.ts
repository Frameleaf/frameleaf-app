export { UUID_REGEX } from './uuid';

export type SharedLinkTab = 'all' | 'album' | 'individual';

export interface Lang {
  name: string;
  code: string;
  rtl?: boolean;
}

export enum AssetAction {
  ARCHIVE = 'archive',
  UNARCHIVE = 'unarchive',
  TRASH = 'trash',
  DELETE = 'delete',
  RESTORE = 'restore',
  STACK = 'stack',
  UNSTACK = 'unstack',
  SET_STACK_PRIMARY_ASSET = 'set-stack-primary-asset',
  REMOVE_ASSET_FROM_STACK = 'remove-asset-from-stack',
  SET_VISIBILITY_LOCKED = 'set-visibility-locked',
  SET_VISIBILITY_TIMELINE = 'set-visibility-timeline',
  SET_PERSON_FEATURED_PHOTO = 'set-person-featured-photo',
  RATING = 'rating',
}

export enum ProjectionType {
  EQUIRECTANGULAR = 'EQUIRECTANGULAR',
  CUBEMAP = 'CUBEMAP',
  CUBESTRIP = 'CUBESTRIP',
  EQUIRECTANGULAR_STEREO = 'EQUIRECTANGULAR_STEREO',
  CUBEMAP_STEREO = 'CUBEMAP_STEREO',
  CUBESTRIP_STEREO = 'CUBESTRIP_STEREO',
  CYLINDER = 'CYLINDER',
  NONE = 'NONE',
  /** FL-968: dual-lens 360° video stitched server-side for playback. */
  DUAL_FISHEYE = 'DUAL_FISHEYE',
  /** FL-968: equiangular cubemap 360° video stitched server-side for playback. */
  EQUIANGULAR_CUBEMAP = 'EQUIANGULAR_CUBEMAP',
}

export enum QueryParameter {
  ACTION = 'action',
  ASSET_ID = 'assetId',
  ID = 'id',
  IS_OPEN = 'isOpen',
  IS_SAVED = 'isSaved',
  OPEN_SETTING = 'openSetting',
  PREVIOUS_ROUTE = 'previousRoute',
  QUERY = 'query',
  SEARCHED_PEOPLE = 'searchedPeople',
  SMART_SEARCH = 'smartSearch',
  PAGE = 'page',
  PATH = 'path',
}

export enum SessionStorageKey {
  SCROLL_POSITION = 'scrollPosition',
}

export enum OpenQueryParam {
  OAUTH = 'oauth',
  JOB = 'job',
  STORAGE_TEMPLATE = 'storage-template',
  NOTIFICATIONS = 'notifications',
  PURCHASE_SETTINGS = 'user-purchase-settings',
  SHARING = 'sharing',
  /** FL-47: trash retention settings section. */
  TRASH = 'trash',
  /** FL-59: image description and enrichment settings section. */
  IMAGE_DESCRIPTION = 'descriptions',
  /** FL-74: originals and preservation settings section. */
  PRESERVATION = 'preservation',
}

export enum QueryType {
  SMART = 'smart',
  METADATA = 'metadata',
  DESCRIPTION = 'description',
  FULL_PATH = 'fullPath',
  OCR = 'ocr',
}

export enum SettingInputFieldType {
  EMAIL = 'email',
  TEXT = 'text',
  NUMBER = 'number',
  PASSWORD = 'password',
  COLOR = 'color',
  NAME = 'name',
}

export enum MediaType {
  All = 'all',
  Image = 'image',
  Video = 'video',
}

export enum ProgressBarStatus {
  Playing = 'playing',
  Paused = 'paused',
}

export enum BackupFileStatus {
  OK,
  DifferentVersion,
  UnknownVersion,
}

const UTC_YEAR_MONTH: Intl.DateTimeFormatOptions = {
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
};

export const dateFormats = {
  album: {
    ...UTC_YEAR_MONTH,
    day: 'numeric',
  } satisfies Intl.DateTimeFormatOptions,
  albumShort: UTC_YEAR_MONTH satisfies Intl.DateTimeFormatOptions,
  settings: {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  } satisfies Intl.DateTimeFormatOptions,
};

export const validQueryTypes = new Set<QueryType>(Object.values(QueryType));

export const timeToLoadTheMap = 100;
export const timeBeforeShowLoadingSpinner = 100;
export const timeDebounceOnSearch = 300;
export const assetViewerFadeDuration = 150;

/** Debounce window and upper bound for coalescing live WebSocket asset additions. */
export const LIVE_ADDITIONS_QUIET_MS = 3000;
export const LIVE_ADDITIONS_MAX_WAIT_MS = 30_000;

export const fallbackLocale = {
  code: 'en-US',
  name: 'English (US)',
};

export const defaultLang: Lang = { name: 'English', code: 'en' };

const LOCALE_ENTRIES: ReadonlyArray<readonly [code: string, name: string]> = [
  ['af-ZA', 'Afrikaans (South Africa)'],
  ['sq-AL', 'Albanian (Albania)'],
  ['ar-DZ', 'Arabic (Algeria)'],
  ['ar-BH', 'Arabic (Bahrain)'],
  ['ar-EG', 'Arabic (Egypt)'],
  ['ar-IQ', 'Arabic (Iraq)'],
  ['ar-JO', 'Arabic (Jordan)'],
  ['ar-KW', 'Arabic (Kuwait)'],
  ['ar-LB', 'Arabic (Lebanon)'],
  ['ar-LY', 'Arabic (Libya)'],
  ['ar-MA', 'Arabic (Morocco)'],
  ['ar-OM', 'Arabic (Oman)'],
  ['ar-QA', 'Arabic (Qatar)'],
  ['ar-SA', 'Arabic (Saudi Arabia)'],
  ['ar-SY', 'Arabic (Syria)'],
  ['ar-TN', 'Arabic (Tunisia)'],
  ['ar-AE', 'Arabic (United Arab Emirates)'],
  ['ar-YE', 'Arabic (Yemen)'],
  ['hy-AM', 'Armenian (Armenia)'],
  ['az-AZ', 'Azerbaijani (Azerbaijan)'],
  ['eu-ES', 'Basque (Spain)'],
  ['be-BY', 'Belarusian (Belarus)'],
  ['bn-IN', 'Bengali (India)'],
  ['bs-BA', 'Bosnian (Bosnia and Herzegovina)'],
  ['bg-BG', 'Bulgarian (Bulgaria)'],
  ['ca-ES', 'Catalan (Spain)'],
  ['zh-CN', 'Chinese (China)'],
  ['zh-HK', 'Chinese (Hong Kong SAR China)'],
  ['zh-MO', 'Chinese (Macao SAR China)'],
  ['zh-SG', 'Chinese (Singapore)'],
  ['zh-TW', 'Chinese (Taiwan)'],
  ['hr-HR', 'Croatian (Croatia)'],
  ['cs-CZ', 'Czech (Czech Republic)'],
  ['da-DK', 'Danish (Denmark)'],
  ['nl-BE', 'Dutch (Belgium)'],
  ['nl-NL', 'Dutch (Netherlands)'],
  ['en-AU', 'English (Australia)'],
  ['en-BZ', 'English (Belize)'],
  ['en-CA', 'English (Canada)'],
  ['en-IE', 'English (Ireland)'],
  ['en-JM', 'English (Jamaica)'],
  ['en-NZ', 'English (New Zealand)'],
  ['en-PH', 'English (Philippines)'],
  ['en-ZA', 'English (South Africa)'],
  ['en-TT', 'English (Trinidad and Tobago)'],
  ['en-VI', 'English (U.S. Virgin Islands)'],
  ['en-GB', 'English (United Kingdom)'],
  ['en-US', 'English (United States)'],
  ['en-ZW', 'English (Zimbabwe)'],
  ['et-EE', 'Estonian (Estonia)'],
  ['fo-FO', 'Faroese (Faroe Islands)'],
  ['fi-FI', 'Finnish (Finland)'],
  ['fr-BE', 'French (Belgium)'],
  ['fr-CA', 'French (Canada)'],
  ['fr-FR', 'French (France)'],
  ['fr-LU', 'French (Luxembourg)'],
  ['fr-MC', 'French (Monaco)'],
  ['fr-CH', 'French (Switzerland)'],
  ['gl-ES', 'Galician (Spain)'],
  ['ka-GE', 'Georgian (Georgia)'],
  ['de-AT', 'German (Austria)'],
  ['de-DE', 'German (Germany)'],
  ['de-LI', 'German (Liechtenstein)'],
  ['de-LU', 'German (Luxembourg)'],
  ['de-CH', 'German (Switzerland)'],
  ['el-GR', 'Greek (Greece)'],
  ['gu-IN', 'Gujarati (India)'],
  ['he-IL', 'Hebrew (Israel)'],
  ['hi-IN', 'Hindi (India)'],
  ['hu-HU', 'Hungarian (Hungary)'],
  ['is-IS', 'Icelandic (Iceland)'],
  ['id-ID', 'Indonesian (Indonesia)'],
  ['it-IT', 'Italian (Italy)'],
  ['it-CH', 'Italian (Switzerland)'],
  ['ja-JP', 'Japanese (Japan)'],
  ['kn-IN', 'Kannada (India)'],
  ['kk-KZ', 'Kazakh (Kazakhstan)'],
  ['kok-IN', 'Konkani (India)'],
  ['ko-KR', 'Korean (South Korea)'],
  ['lv-LV', 'Latvian (Latvia)'],
  ['lt-LT', 'Lithuanian (Lithuania)'],
  ['mk-MK', 'Macedonian (Macedonia)'],
  ['ms-BN', 'Malay (Brunei)'],
  ['ms-MY', 'Malay (Malaysia)'],
  ['ml-IN', 'Malayalam (India)'],
  ['mt-MT', 'Maltese (Malta)'],
  ['mr-IN', 'Marathi (India)'],
  ['mn-MN', 'Mongolian (Mongolia)'],
  ['se-NO', 'Northern Sami (Norway)'],
  ['nb-NO', 'Norwegian Bokmål (Norway)'],
  ['nn-NO', 'Norwegian Nynorsk (Norway)'],
  ['fa-IR', 'Persian (Iran)'],
  ['pl-PL', 'Polish (Poland)'],
  ['pt-BR', 'Portuguese (Brazil)'],
  ['pt-PT', 'Portuguese (Portugal)'],
  ['pa-IN', 'Punjabi (India)'],
  ['ro-RO', 'Romanian (Romania)'],
  ['ru-RU', 'Russian (Russia)'],
  ['sr-BA', 'Serbian (Bosnia and Herzegovina)'],
  ['sr-CS', 'Serbian (Serbia And Montenegro)'],
  ['sk-SK', 'Slovak (Slovakia)'],
  ['sl-SI', 'Slovenian (Slovenia)'],
  ['es-AR', 'Spanish (Argentina)'],
  ['es-BO', 'Spanish (Bolivia)'],
  ['es-CL', 'Spanish (Chile)'],
  ['es-CO', 'Spanish (Colombia)'],
  ['es-CR', 'Spanish (Costa Rica)'],
  ['es-DO', 'Spanish (Dominican Republic)'],
  ['es-EC', 'Spanish (Ecuador)'],
  ['es-SV', 'Spanish (El Salvador)'],
  ['es-GT', 'Spanish (Guatemala)'],
  ['es-HN', 'Spanish (Honduras)'],
  ['es-MX', 'Spanish (Mexico)'],
  ['es-NI', 'Spanish (Nicaragua)'],
  ['es-PA', 'Spanish (Panama)'],
  ['es-PY', 'Spanish (Paraguay)'],
  ['es-PE', 'Spanish (Peru)'],
  ['es-PR', 'Spanish (Puerto Rico)'],
  ['es-ES', 'Spanish (Spain)'],
  ['es-UY', 'Spanish (Uruguay)'],
  ['es-VE', 'Spanish (Venezuela)'],
  ['sw-KE', 'Swahili (Kenya)'],
  ['sv-FI', 'Swedish (Finland)'],
  ['sv-SE', 'Swedish (Sweden)'],
  ['te-IN', 'Telugu (India)'],
  ['th-TH', 'Thai (Thailand)'],
  ['tn-ZA', 'Tswana (South Africa)'],
  ['tr-TR', 'Turkish (Turkey)'],
  ['uk-UA', 'Ukrainian (Ukraine)'],
  ['uz-UZ', 'Uzbek (Uzbekistan)'],
  ['vi-VN', 'Vietnamese (Vietnam)'],
  ['cy-GB', 'Welsh (United Kingdom)'],
  ['xh-ZA', 'Xhosa (South Africa)'],
  ['zu-ZA', 'Zulu (South Africa)'],
];

export const locales = LOCALE_ENTRIES.map(([code, name]) => ({ code, name }));
