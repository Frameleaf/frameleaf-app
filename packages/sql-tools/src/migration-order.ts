import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, parse as parsePath } from 'node:path';

export const ORDER_FILENAME = 'ORDER';
const RENAMES_FILENAME = 'RENAMES';

const arraysEqual = (left: string[], right: string[]): boolean =>
  left.length === right.length && left.every((value, index) => right[index] === value);

const findDuplicates = (names: string[]): string[] => [
  ...new Set(names.filter((name, index) => names.indexOf(name) !== index)),
];

export const computeOrder = (fileNames: string[]): string[] =>
  fileNames
    .filter((name) => name !== ORDER_FILENAME && name !== RENAMES_FILENAME)
    .map((name) => parsePath(name).name)
    .toSorted();

export const parseOrder = (content: string): string[] =>
  content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

const findPrefixViolation = (base: string[], current: string[]): string | undefined => {
  if (base.length > current.length) {
    return `${ORDER_FILENAME} has fewer entries (${current.length}) than the baseline (${base.length}); migrations cannot be removed`;
  }
  const index = base.findIndex((name, i) => current[i] !== name);
  return index === -1
    ? undefined
    : `${ORDER_FILENAME} is not append-only: expected "${base[index]}" at position ${index + 1}, found "${current[index]}". New migrations must sort after all existing migrations`;
};

export type VerifyOrderInput = {
  actual: string[];
  expected: string[];
  appendOnlyFrom?: string[];
};

export const verifyOrderContent = ({ actual, expected, appendOnlyFrom }: VerifyOrderInput): string[] => {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);

  const errors = [
    ...findDuplicates(expected).map((name) => `Duplicate migration name "${name}"`),
    ...findDuplicates(actual).map((name) => `Duplicate ${ORDER_FILENAME} entry "${name}"`),
    ...[...expectedSet].filter((name) => !actualSet.has(name)).map((name) => `Migration "${name}" is missing from ${ORDER_FILENAME}`),
    ...[...actualSet].filter((name) => !expectedSet.has(name)).map((name) => `"${name}" is listed in ${ORDER_FILENAME} but does not exist`),
  ];

  if (errors.length === 0 && !arraysEqual(actual, expected)) {
    errors.push(`${ORDER_FILENAME} entries are out of order (expected sorted migration names)`);
  }
  if (errors.length === 0 && appendOnlyFrom) {
    const violation = findPrefixViolation(appendOnlyFrom, actual);
    if (violation) errors.push(violation);
  }
  return errors;
};

export const listMigrationNames = (folder: string): string[] =>
  computeOrder(
    readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name),
  );

export const readOrder = (folder: string): string[] | undefined => {
  const filePath = join(folder, ORDER_FILENAME);
  return existsSync(filePath) ? parseOrder(readFileSync(filePath, 'utf8')) : undefined;
};

export const writeOrder = (folder: string, names: string[]): void => {
  writeFileSync(join(folder, ORDER_FILENAME), names.map((name) => `${name}\n`).join(''));
};

export const syncOrder = (folder: string): { previous?: string[]; next: string[]; changed: boolean } => {
  const previous = readOrder(folder);
  const next = listMigrationNames(folder);
  const changed = previous === undefined || !arraysEqual(previous, next);
  if (changed) writeOrder(folder, next);
  return { previous, next, changed };
};

export const maybeSyncOrder = (folder: string): boolean =>
  existsSync(join(folder, ORDER_FILENAME)) ? syncOrder(folder).changed : false;

export type VerifyOrderOptions = {
  appendOnlyFrom?: string[];
};

export const verifyOrder = (folder: string, { appendOnlyFrom }: VerifyOrderOptions = {}): string[] => {
  const actual = readOrder(folder);
  if (actual === undefined) {
    return [`Missing ${ORDER_FILENAME} file in ${folder} (run \`sql-tools migrations sync-order\` to create it)`];
  }
  return verifyOrderContent({
    actual,
    expected: listMigrationNames(folder),
    appendOnlyFrom,
  });
};
