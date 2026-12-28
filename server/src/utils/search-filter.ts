import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { SearchFilter, SearchFilterBranch } from 'src/dtos/search.dto.js';
import { AssetVisibility, Permission } from 'src/enum.js';
import { isGranted, requireElevatedPermission } from 'src/utils/access.js';

type EnumFieldKey = 'type' | 'visibility';
type EnumOperatorKey = keyof NonNullable<SearchFilterBranch[EnumFieldKey]>;
type EnumOperands<T> = { eq: T; ne: T; in: T[]; notIn: T[] };
type EnumPredicate<T> = { [K in EnumOperatorKey]?: EnumOperands<T>[K] };
type IdCollectionField = 'albumSubtreeIds' | 'albumIds' | 'personIds' | 'petIds' | 'tagIds';

const PLACE_FILTER_KEYS = ['community', 'city', 'state', 'country'] as const;
const ID_OPERATORS = ['any', 'all', 'none'] as const;
const INCLUSIVE_PERSON_OPERATORS = ['any', 'all'] as const;

const allBranches = (filter: SearchFilter): SearchFilterBranch[] => [filter, ...(filter.or ?? [])];

const predicateAllows = <T>(predicate: EnumPredicate<T>, target: T): boolean => {
  const { eq, ne, in: included, notIn: excluded, ...remaining } = predicate;
  void (remaining satisfies Record<string, never>);

  if (eq !== undefined && eq !== target) {
    return false;
  }
  if (ne !== undefined && ne === target) {
    return false;
  }
  if (included !== undefined && !included.includes(target)) {
    return false;
  }
  if (excluded !== undefined && excluded.includes(target)) {
    return false;
  }
  return true;
};

const activeFieldPredicates = <F extends EnumFieldKey>(filter: SearchFilter, field: F) => {
  if (filter[field] !== undefined) {
    return [filter[field]];
  }
  return allBranches(filter)
    .map((branch) => branch[field])
    .filter((predicate) => predicate !== undefined);
};

export const applyLockedVisibilityPolicy = (auth: AuthDto, filter: SearchFilter): SearchFilter => {
  if (auth.session?.hasElevatedPermission) {
    return filter;
  }

  const visibilityPredicates = activeFieldPredicates(filter, 'visibility');
  if (visibilityPredicates.some((predicate) => predicateAllows(predicate, AssetVisibility.Locked))) {
    requireElevatedPermission(auth);
  }

  if (filter.visibility !== undefined) {
    return filter;
  }

  return { ...filter, visibility: { ne: AssetVisibility.Locked } };
};

export const filterUsesLocation = (filter: SearchFilter): boolean =>
  allBranches(filter).some((branch) => PLACE_FILTER_KEYS.some((field) => branch[field] !== undefined));

export const usesLocationFilter = (dto: {
  community?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
}): boolean => PLACE_FILTER_KEYS.some((field) => dto[field] !== undefined);

export const collectFilterIds = (filter: SearchFilter, field: IdCollectionField): string[] => {
  const uniqueIds = new Set<string>();

  for (const branch of allBranches(filter)) {
    const group = branch[field];
    if (!group) {
      continue;
    }
    for (const operator of ID_OPERATORS) {
      for (const id of group[operator] ?? []) {
        uniqueIds.add(id);
      }
    }
  }

  return [...uniqueIds];
};

export const filterNamesPeople = (filter: SearchFilter | undefined): boolean => {
  const personCondition = filter?.personIds;
  if (!personCondition) {
    return false;
  }
  return INCLUSIVE_PERSON_OPERATORS.some((operator) => (personCondition[operator]?.length ?? 0) > 0);
};

export const requirePetFilterAllowed = (auth: AuthDto, petIds: readonly string[] | undefined): void => {
  if (auth.sharedLink && petIds && petIds.length > 0) {
    throw new BadRequestException('Pet filters are not available through a shared link');
  }
};

export const requireSourceFilterAllowed = (auth: AuthDto, filter: SearchFilter): void => {
  const requestsSource = allBranches(filter).some((branch) => Boolean(branch.source));
  if (!requestsSource) {
    return;
  }

  const lacksApiKeyPermission =
    Boolean(auth.apiKey) && !isGranted({ requested: [Permission.AssetSourceRead], current: auth.apiKey!.permissions });

  if (auth.sharedLink || lacksApiKeyPermission) {
    throw new ForbiddenException('Source filters require assetSource.read access');
  }
};
