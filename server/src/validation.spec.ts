import { expect, suite, test } from 'vitest';
import { z } from 'zod';
import { IsNotSiblingOf, toEmail, toEmailOrUsername, toUsername } from 'src/validation.js';

suite('validation schemas and refinements', () => {
  suite('IsNotSiblingOf refinement', () => {
    const baseObject = z.object({
      alpha: z.string().optional(),
      beta: z.string().optional(),
      gamma: z.string().optional(),
      extra: z.string().optional(),
    });

    const schema = baseObject
      .pipe(IsNotSiblingOf(baseObject, 'alpha', ['beta']))
      .pipe(IsNotSiblingOf(baseObject, 'beta', ['alpha', 'gamma']))
      .pipe(IsNotSiblingOf(baseObject, 'gamma', ['beta']));

    test('accepts a single restricted field paired with an unrelated field', () => {
      expect(schema.safeParse({ alpha: 'one', extra: 'two' }).success).toBe(true);
    });

    test('rejects mutually exclusive sibling fields with a descriptive error', () => {
      const parsed = schema.safeParse({ alpha: 'one', beta: 'two' });
      expect(parsed.success).toBe(false);
      expect(parsed.success ? '' : parsed.error.issues[0].message).toBe('alpha cannot exist alongside beta');
    });

    test('accepts non-conflicting restricted fields present together', () => {
      expect(schema.safeParse({ alpha: 'one', gamma: 'two' }).success).toBe(true);
    });
  });

  suite('toEmail parser', () => {
    const validEmails = [
      'test@example.com',
      'test@frameleaf',
      'first.last+tag@example.com',
      'tëst@example.com',
      'leoñ@example.com',
      'user@яндекс.рф',
      'user@xn--d1acpjx3f.xn--p1ai',
      '测试@例子.广告',
      'user@ท่องเที่ยว.ไทย',
    ];

    test.each(validEmails)('accepts valid email %s', (candidate) => {
      expect(toEmail.safeParse(candidate).success).toBe(true);
    });

    const invalidEmails = [
      'frameleaf',
      'test@@example.com',
      'test user@example.com',
      'test@example..com',
      'test@-example.com',
    ];

    test.each(invalidEmails)('rejects malformed email %s', (candidate) => {
      expect(toEmail.safeParse(candidate).success).toBe(false);
    });

    test('normalizes email casing to lowercase', () => {
      expect(toEmail.parse('tÉst@Example.Com')).toBe('tést@example.com');
    });
  });

  suite('toUsername (FL-790)', () => {
    test('trims surrounding whitespace while preserving original casing', () => {
      expect(toUsername.parse('  Grandma ')).toBe('Grandma');
    });

    test('enforces the 64-character limit by Unicode code points rather than UTF-16 code units', () => {
      expect(toUsername.safeParse('🌿'.repeat(64)).success).toBe(true);
      expect(toUsername.safeParse('🌿'.repeat(65)).success).toBe(false);
    });

    test.each(['', ' '.repeat(3), 'a@b', 'x'.repeat(65)])('rejects invalid username %j', (candidate) => {
      expect(toUsername.safeParse(candidate).success).toBe(false);
    });
  });

  suite('toEmailOrUsername (FL-790)', () => {
    test('lowercases a plain username', () => expect(toEmailOrUsername.parse('Grandma')).toBe('grandma'));
    test('lowercases an email address', () =>
      expect(toEmailOrUsername.parse('Test@Example.com')).toBe('test@example.com'));
    test.each(['', 'not@an email', '@'])('rejects invalid identifier %j', (candidate) =>
      expect(toEmailOrUsername.safeParse(candidate).success).toBe(false),
    );
  });
});
