import { escape } from 'lodash-es';

const TAG_PLACEHOLDER_PATTERN = /{(.*?)}/g;

export const replaceTemplateTags = (template: string, variables: Record<string, string | undefined>): string =>
  template.replaceAll(TAG_PLACEHOLDER_PATTERN, (placeholder, key: string) => {
    if (!Object.hasOwn(variables, key)) {
      return placeholder;
    }
    const replacement = variables[key];
    return replacement === undefined ? placeholder : escape(replacement);
  });
