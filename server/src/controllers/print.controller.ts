import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Next,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  PrintAddressLookupDto,
  PrintAddressLookupResponseDto,
  PrintAddressSearchDto,
  PrintAddressSearchResponseDto,
  PrintCatalogueQueryDto,
  PrintCatalogueResponseDto,
  PrintOrderCreateDto,
  PrintOrderListResponseDto,
  PrintOrderResponseDto,
  PrintProblemDto,
  PrintProjectCreateDto,
  PrintProjectListQueryDto,
  PrintProjectListResponseDto,
  PrintProjectResponseDto,
  PrintProjectUpdateDto,
  PrintQuoteDto,
  PrintQuoteResponseDto,
  PrintStoreSearchQueryDto,
  PrintStoreSearchResponseDto,
} from 'src/dtos/print.dto.js';
import { ApiTag } from 'src/enum.js';
import { Auth, Authenticated, FileResponse } from 'src/middleware/auth.guard.js';
import { PrintsGuard } from 'src/middleware/prints.guard.js';
import { RATE_LIMITS, RateLimited } from 'src/middleware/rate-limit.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PrintService } from 'src/services/print.service.js';
import { sendFile } from 'src/utils/file.js';
import { UUIDParamDto } from 'src/validation.js';

const history = () => new HistoryBuilder().added('v3');

/** FL-1065, FL-1067: prints, wall art, photo books and calendars. Products, prices and the lab are SAMPLE (FL-841). */
@ApiTags(ApiTag.Prints)
@Controller('prints')
@UseGuards(PrintsGuard)
export class PrintController {
  constructor(
    private service: PrintService,
    private logger: LoggingRepository,
  ) {}

  @Get('catalogue')
  @Authenticated()
  @Endpoint({
    summary: 'Print products and prices',
    description: 'Products, sizes, finishes, delivery speeds, providers, book and calendar sizes, and spread layouts.',
    history: history(),
  })
  getPrintCatalogue(@Auth() auth: AuthDto, @Query() query: PrintCatalogueQueryDto): Promise<PrintCatalogueResponseDto> {
    return this.service.getCatalogue(auth, query?.country);
  }

  @Get('stores')
  @Authenticated()
  @Endpoint({
    summary: 'Search nearby US Walgreens pickup stores',
    description: 'Finds Walgreens & Duane Reade photo locations offering 1-hour store pickup in the United States.',
    history: history(),
  })
  searchPrintStores(
    @Auth() auth: AuthDto,
    @Query() query: PrintStoreSearchQueryDto,
  ): Promise<PrintStoreSearchResponseDto> {
    return this.service.searchStores(auth, query);
  }

  @Post('addresses/search')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Endpoint({
    summary: 'Suggest delivery addresses',
    description:
      'Addresses that match what is typed so far, in one country. Frameleaf Cloud asks Google Maps, which receives the typed text and nothing about the person. The catalogue’s `addressSearch` says whether it answers.',
    history: history(),
  })
  searchPrintAddresses(
    @Auth() auth: AuthDto,
    @Body() dto: PrintAddressSearchDto,
  ): Promise<PrintAddressSearchResponseDto> {
    return this.service.searchAddresses(auth, dto);
  }

  @Post('addresses/lookup')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Endpoint({
    summary: 'The parts of a suggested address',
    description: 'Street, city, region, postcode and country of one suggestion; a part that is not known is empty.',
    history: history(),
  })
  lookupPrintAddress(
    @Auth() auth: AuthDto,
    @Body() dto: PrintAddressLookupDto,
  ): Promise<PrintAddressLookupResponseDto> {
    return this.service.lookupAddress(auth, dto);
  }

  @Post('quote')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Endpoint({
    summary: 'Price a basket',
    description:
      'Prices each line at today’s prices with how well each photo prints at its size (pixels per inch after the crop; below 150 looks soft), the largest size that looks good, and why a line can’t be printed.',
    history: history(),
  })
  quotePrints(@Auth() auth: AuthDto, @Body() dto: PrintQuoteDto): Promise<PrintQuoteResponseDto> {
    return this.service.quote(auth, dto);
  }

  @Post('orders')
  @RateLimited(RATE_LIMITS.printOrder)
  @Authenticated()
  @Endpoint({
    summary: 'Order prints',
    description:
      'Pays through Frameleaf Cloud checkout, then makes the print-ready files and hands them to the lab. 409 with code `cloud_unlinked`, `undeliverable`, `unavailable`, `unprintable` or `price_changed`; 402 `declined` and 503 `unreachable` charge nothing.',
    history: history(),
  })
  createPrintOrder(
    @Auth() auth: AuthDto,
    @Body() dto: PrintOrderCreateDto,
    @Req() req: Request,
  ): Promise<PrintOrderResponseDto> {
    return this.service.createOrder(auth, dto, req.hostname);
  }

  @Get('orders')
  @Authenticated()
  @Endpoint({ summary: 'Your print orders', description: 'Newest first, with where each one is.', history: history() })
  getPrintOrders(@Auth() auth: AuthDto): Promise<PrintOrderListResponseDto> {
    return this.service.getOrders(auth);
  }

  @Get('orders/:id')
  @Authenticated()
  @Endpoint({ summary: 'A print order', description: 'The order with its timeline and tracking.', history: history() })
  getPrintOrder(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<PrintOrderResponseDto> {
    return this.service.getOrder(auth, id);
  }

  @Post('orders/:id/problem')
  @Authenticated()
  @Endpoint({
    summary: 'Report a problem with an order',
    description: 'Something arrived damaged or printed badly: it is reprinted at no cost.',
    history: history(),
  })
  reportPrintProblem(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: PrintProblemDto,
  ): Promise<PrintOrderResponseDto> {
    return this.service.reportProblem(auth, id, dto);
  }

  @Post('orders/:id/again')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Endpoint({
    summary: 'Order again',
    description: 'The order’s items priced at today’s prices, for the basket. Nothing is ordered.',
    history: history(),
  })
  orderPrintsAgain(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<PrintQuoteResponseDto> {
    return this.service.orderAgain(auth, id);
  }

  @Post('projects')
  @Authenticated()
  @Endpoint({
    summary: 'Start a photo book or calendar',
    description:
      'Designs a book or calendar from an album, a memory or chosen photos: best photos largest, videos left out, Locked photos only after the PIN.',
    history: history(),
  })
  createPrintProject(@Auth() auth: AuthDto, @Body() dto: PrintProjectCreateDto): Promise<PrintProjectResponseDto> {
    return this.service.createProject(auth, dto);
  }

  @Get('projects')
  @Authenticated()
  @Endpoint({ summary: 'Your photo books and calendars', description: 'Drafts, or the trash.', history: history() })
  getPrintProjects(
    @Auth() auth: AuthDto,
    @Query() dto: PrintProjectListQueryDto,
  ): Promise<PrintProjectListResponseDto> {
    return this.service.getProjects(auth, dto);
  }

  @Get('projects/:id')
  @Authenticated()
  @Endpoint({
    summary: 'A photo book or calendar',
    description: 'The draft with its price and warnings.',
    history: history(),
  })
  getPrintProject(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<PrintProjectResponseDto> {
    return this.service.getProject(auth, id);
  }

  @Put('projects/:id')
  @Authenticated()
  @Endpoint({
    summary: 'Save a photo book or calendar',
    description: '409 with code `revision` when it was saved elsewhere since this edit began.',
    history: history(),
  })
  updatePrintProject(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: PrintProjectUpdateDto,
  ): Promise<PrintProjectResponseDto> {
    return this.service.updateProject(auth, id, dto);
  }

  @Delete('projects/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated()
  @Endpoint({
    summary: 'Move a photo book or calendar to the trash',
    description: 'It stays in the trash for 30 days.',
    history: history(),
  })
  trashPrintProject(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.trashProject(auth, id);
  }

  @Delete('projects/:id/permanent')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated()
  @Endpoint({
    summary: 'Delete a photo book or calendar permanently',
    description: 'Only from the trash; it cannot be restored afterwards.',
    history: history(),
  })
  deletePrintProject(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.deleteProject(auth, id);
  }

  @Post('projects/:id/restore')
  @Authenticated()
  @Endpoint({
    summary: 'Restore a photo book or calendar',
    description: 'Takes it out of the trash.',
    history: history(),
  })
  restorePrintProject(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<PrintProjectResponseDto> {
    return this.service.restoreProject(auth, id);
  }

  @Post('projects/:id/render')
  @RateLimited(RATE_LIMITS.printPreview)
  @FileResponse()
  @Authenticated()
  @Endpoint({
    summary: 'Preview a photo book or calendar as a PDF',
    description: 'A lower-resolution PDF of the draft as it is now.',
    history: history(),
  })
  async renderPrintProject(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Res() res: Response,
    @Next() next: NextFunction,
  ) {
    await sendFile(res, next, () => this.service.renderProject(auth, id), this.logger);
  }
}
