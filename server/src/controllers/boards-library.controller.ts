import { Body, Controller, Get, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { BoardsLibraryResponseDto, BoardsLibraryUpdateDto } from 'src/dtos/boards-library.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { BoardsLibraryService } from 'src/services/boards-library.service.js';

/** FL-2493: Boards collections and creators that show in the Library too. Ids only, so a preference permission is enough. */
@ApiTags(ApiTag.Albums)
@Controller('boards/library')
export class BoardsLibraryController {
  constructor(private service: BoardsLibraryService) {}

  @Get()
  @Authenticated({ permission: Permission.UserPreferenceRead })
  @Endpoint({
    summary: 'Which Boards collections and creators show in the Library',
    history: new HistoryBuilder().added('v3'),
  })
  getBoardsLibrary(@Auth() auth: AuthDto): Promise<BoardsLibraryResponseDto> {
    return this.service.get(auth);
  }

  @Put()
  @Authenticated({ permission: Permission.UserPreferenceUpdate })
  @Endpoint({
    summary: 'Show a Boards collection or creator in the Library, or stop showing it',
    description:
      'Covers what is already saved, what is added later and every collection inside. Stopping puts back what was there before: an item that was in the Library by itself stays, and so does one that another shown collection or creator holds. Nothing is deleted or moved to trash. A large collection goes on in the background; read updating until it is false.',
    history: new HistoryBuilder().added('v3'),
  })
  updateBoardsLibrary(@Auth() auth: AuthDto, @Body() dto: BoardsLibraryUpdateDto): Promise<BoardsLibraryResponseDto> {
    return this.service.update(auth, dto);
  }
}
