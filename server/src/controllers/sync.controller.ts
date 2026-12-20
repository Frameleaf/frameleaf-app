import { Body, Controller, Delete, Get, Header, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { SyncAckDeleteDto, SyncAckDto, SyncAckSetDto, SyncAckV2Dto, SyncStreamDto } from 'src/dtos/sync.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { GlobalExceptionFilter } from 'src/middleware/global-exception.filter.js';
import { SyncService } from 'src/services/sync.service.js';

const filterLegacySyncAcks = (entries: SyncAckV2Dto[]): SyncAckDto[] => {
  const legacyEntries: SyncAckDto[] = [];
  for (const entry of entries) {
    const parsed = SyncAckDto.schema.safeParse(entry);
    if (parsed.success) {
      legacyEntries.push(parsed.data);
    }
  }
  return legacyEntries;
};

@ApiTags(ApiTag.Sync)
@Controller('sync')
export class SyncController {
  constructor(
    private readonly syncService: SyncService,
    private readonly exceptionFilter: GlobalExceptionFilter,
  ) {}

  // ---------------------------------------------------------------------------
  // Delta Stream
  // ---------------------------------------------------------------------------

  @Post('stream')
  @Authenticated({ permission: Permission.SyncStream })
  @Header('Content-Type', 'application/jsonlines+json')
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Stream sync changes',
    description:
      'Retrieve a JSON lines streamed response of changes for synchronization. This endpoint is used by the mobile app to efficiently stay up to date with changes.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async getSyncStream(
    @Auth() auth: AuthDto,
    @Req() req: Request,
    @Res() res: Response,
    @Body() body: SyncStreamDto,
  ): Promise<void> {
    try {
      await this.syncService.stream(auth, res, body);
    } catch (error: unknown) {
      this.exceptionFilter.handleError(req, res, error as Error);
      // Terminate an already-flushed stream so mobile clients fail fast and retry instead of hanging.
      if (res.headersSent && !res.destroyed) {
        res.destroy();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Checkpoint Acknowledgements
  // ---------------------------------------------------------------------------

  @Get('ack')
  @Authenticated({ permission: Permission.SyncCheckpointRead })
  @Endpoint({
    summary: 'Retrieve acknowledgements',
    description:
      'Retrieve the legacy synchronization acknowledgments for the current session. Use GET /sync/ack/v2 for all sync families, including album source links.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async getSyncAck(@Auth() auth: AuthDto): Promise<SyncAckDto[]> {
    const allAcks = await this.syncService.getAcks(auth);
    return filterLegacySyncAcks(allAcks);
  }

  @Get('ack/v2')
  @Authenticated({ permission: Permission.SyncCheckpointRead })
  @Endpoint({
    summary: 'Retrieve all acknowledgements',
    description:
      'Retrieve synchronization acknowledgments for every sync family in the current session, including album source links. Acknowledgment IDs are opaque and can be sent unchanged to POST /sync/ack.',
    history: new HistoryBuilder().added('v2'),
  })
  getSyncAckV2(@Auth() auth: AuthDto): Promise<SyncAckV2Dto[]> {
    return this.syncService.getAcks(auth);
  }

  @Post('ack')
  @Authenticated({ permission: Permission.SyncCheckpointUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Acknowledge changes',
    description:
      'Send a list of synchronization acknowledgements to confirm that the latest changes have been received.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  sendSyncAck(@Auth() auth: AuthDto, @Body() body: SyncAckSetDto) {
    return this.syncService.setAcks(auth, body);
  }

  @Delete('ack')
  @Authenticated({ permission: Permission.SyncCheckpointDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete acknowledgements',
    description: 'Delete specific synchronization acknowledgments.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteSyncAck(@Auth() auth: AuthDto, @Body() body: SyncAckDeleteDto): Promise<void> {
    return this.syncService.deleteAcks(auth, body);
  }
}
