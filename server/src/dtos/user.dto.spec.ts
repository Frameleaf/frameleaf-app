import { UserAdminCreateSchema, UserUpdateMeSchema, mapUser } from 'src/dtos/user.dto.js';
import { UserAvatarColor } from 'src/enum.js';
import { UserFactory } from 'test/factories/user.factory.js';

describe('mapUser avatarColor derivation', () => {
  it.each([
    ['', UserAvatarColor.Primary],
    ['a', UserAvatarColor.Orange],
    ['🍁', UserAvatarColor.Amber],
    ['猫🍁', UserAvatarColor.Red],
  ])('derives deterministic avatar color for email %j', (email, expectedColor) => {
    const dto = mapUser(UserFactory.create({ email }));

    expect(dto.avatarColor).toBe(expectedColor);
  });

  it('retains an explicitly configured avatarColor', () => {
    const dto = mapUser(UserFactory.create({ email: 'a', avatarColor: UserAvatarColor.Red }));

    expect(dto.avatarColor).toBe(UserAvatarColor.Red);
  });
});

describe('UserUpdateMeSchema', () => {
  it('accepts local email addresses without a top-level domain', () => {
    const localEmail = 'test@test';
    const parsed = UserUpdateMeSchema.safeParse({
      email: localEmail,
      id: '3fe388e4-2078-44d7-b36c-39d9dee3a657',
    });

    expect(parsed.success).toBe(true);
    expect(parsed.data?.email).toBe(localEmail);
  });
});

describe('UserAdminCreateSchema', () => {
  const basePayload = { password: 'password', name: 'name' };

  it.each([
    { label: 'missing email', input: basePayload },
    { label: 'malformed email string', input: { ...basePayload, email: 'invalid email' } },
    { label: 'array email value', input: { ...basePayload, email: [] } },
    { label: 'object email value', input: { ...basePayload, email: {} } },
  ])('rejects creation payload with $label', ({ input }) => {
    expect(UserAdminCreateSchema.safeParse(input).success).toBe(false);
  });

  it.each(['valid@email.com', 'test@test'])('accepts valid email %j', (email) => {
    const parsed = UserAdminCreateSchema.safeParse({ ...basePayload, email });

    expect(parsed.success).toBe(true);
    expect(parsed.data?.email).toBe(email);
  });
});
