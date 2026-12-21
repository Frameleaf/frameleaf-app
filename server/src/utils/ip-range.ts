import validator from 'validator';
import z from 'zod';

export type IsIPRangeOptions = {
  requireCIDR?: boolean;
};

const INVALID_IP_RANGE_MESSAGE = 'Must be an ip address or ip address range';

const matchesIPOrCIDR = (entry: string, requireCIDR: boolean): boolean => {
  if (validator.isIPRange(entry)) {
    return true;
  }

  return !requireCIDR && validator.isIP(entry);
};

/**
 * Builds a Zod schema validating string arrays as CIDR ranges (or plain IPs when `requireCIDR` is false).
 */
export function IsIPRange(options?: IsIPRangeOptions) {
  const requireCIDR = options?.requireCIDR ?? true;

  return z
    .array(z.string())
    .refine((entries) => entries.every((entry) => matchesIPOrCIDR(entry, requireCIDR)), INVALID_IP_RANGE_MESSAGE);
}
