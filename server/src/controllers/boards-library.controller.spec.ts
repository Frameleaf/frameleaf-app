import { Reflector } from '@nestjs/core';
import { BoardsLibraryController } from 'src/controllers/boards-library.controller.js';
import { BoardsLibraryUpdateDto } from 'src/dtos/boards-library.dto.js';
import { Permission } from 'src/enum.js';
import { getAuthenticatedOptions } from 'src/middleware/auth.guard.js';

const id = '3fe388e4-2078-44d7-b36c-39d9dee3a657';

it('needs the preference permissions and is closed to shared links', () => {
  const reflector = new Reflector();
  for (const [handler, permission] of [
    [BoardsLibraryController.prototype.getBoardsLibrary, Permission.UserPreferenceRead],
    [BoardsLibraryController.prototype.updateBoardsLibrary, Permission.UserPreferenceUpdate],
  ] as const) {
    expect(getAuthenticatedOptions(reflector, handler)).toEqual(
      expect.objectContaining({ permission, sharedLink: false }),
    );
  }
});

it.each([
  [{ collectionId: id, shown: true }, true],
  [{ creatorId: id, shown: false }, true],
  [{ allCreators: true, shown: true }, true],
  [{ shown: true }, false],
  [{ collectionId: id }, false],
  [{ collectionId: id, creatorId: id, shown: true }, false],
  [{ allCreators: false, shown: true }, false],
])('takes exactly one target: %j', (body, valid) => {
  expect(BoardsLibraryUpdateDto.schema.safeParse(body).success).toBe(valid);
});
