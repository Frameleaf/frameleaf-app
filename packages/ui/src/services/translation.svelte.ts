const defaultTranslations = {
  cancel: 'Cancel',
  close: 'Close',
  confirm: 'Confirm',
  expand: 'Expand',
  collapse: 'Collapse',
  code_copy: 'Copy',
  code_copied: 'Copied',
  search_placeholder: 'Search...',
  search_no_results: 'No results',
  prompt_default: 'Are you sure you want to do this?',
  show_password: 'Show password',
  hide_password: 'Hide password',
  dark_theme: 'Toggle dark theme',
  open_menu: 'Open menu',
  command_palette_prompt_default: 'Quickly find pages, actions, or commands',
  command_palette_to_select: 'to select',
  command_palette_to_navigate: 'to navigate',
  command_palette_to_close: 'to close',
  command_palette_to_show_all: 'to show all',
  navigate_next: 'Next',
  navigate_previous: 'Previous',
  open_calendar: 'Open calendar',
  toast_success_title: 'Success',
  toast_info_title: 'Info',
  toast_warning_title: 'Warning',
  toast_danger_title: 'Error',
  save: 'Save',
  supporter: 'Supporter',
};

export type Translations = typeof defaultTranslations;

let translations = $state<Translations>(defaultTranslations);

export const translate = <K extends keyof Translations>(
  key: K,
  overrides?: Partial<Record<K, string>>,
): string => overrides?.[key] ?? translations[key];

export const t = translate;

export const setTranslations = (newTranslations: Partial<Translations>): void => {
  translations = { ...defaultTranslations, ...newTranslations };
};
