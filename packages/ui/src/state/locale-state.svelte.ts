let locale = $state<string | undefined>(undefined);

export const getLocale = (): string | undefined => locale;

export const setLocale = (newLocale: string | undefined): void => {
  locale = newLocale;
};
