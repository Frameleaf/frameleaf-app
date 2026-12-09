import { UserGroupAlbumDto } from 'src/dtos/user-group.dto.js';

describe('sharing with a group', () => {
  it('gives editor or viewer, viewer by default, and never owner', () => {
    expect(UserGroupAlbumDto.schema.parse({})).toEqual({ role: 'viewer' });
    expect(UserGroupAlbumDto.schema.safeParse({ role: 'editor' }).success).toBe(true);
    expect(UserGroupAlbumDto.schema.safeParse({ role: 'owner' }).success).toBe(false);
  });
});
