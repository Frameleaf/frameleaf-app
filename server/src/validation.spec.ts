import { describe, expect, it } from 'vitest';
import z from 'zod';
import { IsNotSiblingOf, toEmail, toEmailOrUsername, toUsername } from 'src/validation.js';

describe('Validation', () => {
  describe('IsNotSiblingOf', () => {
    const MySchemaBase = z.object({
      attribute1: z.string().optional(),
      attribute2: z.string().optional(),
      attribute3: z.string().optional(),
      unrelatedAttribute: z.string().optional(),
    });

    const MySchema = MySchemaBase.pipe(IsNotSiblingOf(MySchemaBase, 'attribute1', ['attribute2']))
      .pipe(IsNotSiblingOf(MySchemaBase, 'attribute2', ['attribute1', 'attribute3']))
      .pipe(IsNotSiblingOf(MySchemaBase, 'attribute3', ['attribute2']));

    it('passes when only one attribute is present', () => {
      const result = MySchema.safeParse({
        attribute1: 'value1',
        unrelatedAttribute: 'value2',
      });
      expect(result.success).toBe(true);
    });

    it('fails when colliding attributes are present', () => {
      const result = MySchema.safeParse({
        attribute1: 'value1',
        attribute2: 'value2',
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toBe('attribute1 cannot exist alongside attribute2');
      }
    });

    it('passes when no colliding attributes are present', () => {
      const result = MySchema.safeParse({
        attribute1: 'value1',
        attribute3: 'value2',
      });
      expect(result.success).toBe(true);
    });
  });

  describe('toEmail', () => {
    it.each([
      'test@example.com',
      'test@immich',
      'first.last+tag@example.com',
      // unicode local parts and internationalized domain names
      'tëst@example.com',
      'leoñ@example.com',
      'test@яндекс.рф',
      'test@xn--d1acpjx3f.xn--p1ai',
      '用户@例子.广告',
      'test@ท่องเที่ยว.ไทย',
    ])('should accept %s', (email) => {
      expect(toEmail.safeParse(email).success).toBe(true);
    });

    it.each(['immich', 'test@@example.com', 'test user@example.com', 'test@example..com', 'test@-example.com'])(
      'should reject %s',
      (email) => {
        expect(toEmail.safeParse(email).success).toBe(false);
      },
    );

    it('should convert the email to lower case', () => {
      expect(toEmail.parse('tÉst@Example.Com')).toBe('tést@example.com');
    });
  });

  describe('toUsername (FL-790)', () => {
    it('keeps a username as typed, trimmed', () => {
      expect(toUsername.parse('  Grandma ')).toBe('Grandma');
    });

    it('counts characters, not the units they are stored in', () => {
      expect(toUsername.safeParse('🌿'.repeat(64)).success).toBe(true);
      expect(toUsername.safeParse('🌿'.repeat(65)).success).toBe(false);
    });

    it.each(['', ' '.repeat(3), 'a@b', 'x'.repeat(65)])('refuses %j', (value) => {
      expect(toUsername.safeParse(value).success).toBe(false);
    });
  });

  describe('toEmailOrUsername (FL-790)', () => {
    it('takes a username as typed, for the database to match ignoring case', () => {
      expect(toEmailOrUsername.parse('Grandma')).toBe('Grandma');
    });

    it('takes an email address and matches it lower-case', () => {
      expect(toEmailOrUsername.parse('Test@Example.com')).toBe('test@example.com');
    });

    it.each(['', 'not@an email', '@'])('refuses %j', (value) => {
      expect(toEmailOrUsername.safeParse(value).success).toBe(false);
    });
  });
});
