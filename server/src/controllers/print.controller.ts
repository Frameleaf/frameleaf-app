import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Next,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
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
  PrintDesignApproveDto,
  PrintDesignCreateDto,
  PrintDesignProofQueryDto,
  PrintDesignStoreQueryDto,
  PrintDesignStoreResponseDto,
  PrintDesignUpdateDto,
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
import { PrintDesignService } from 'src/services/print-design.service.js';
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
    private designs: PrintDesignService,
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

  @Get('store')
  @Authenticated()
  @Endpoint({
    summary: 'The products of the print store',
    description:
      'What Frameleaf Cloud sells in one country, with the sides of each to design. 409 `cloud_unlinked` when this server is not linked to Frameleaf Cloud.',
    history: history(),
  })
  getPrintDesignStore(
    @Auth() auth: AuthDto,
    @Query() query: PrintDesignStoreQueryDto,
  ): Promise<PrintDesignStoreResponseDto> {
    return this.designs.getStore(auth, query);
  }

  @Get('pictures/:id')
  @Authenticated()
  @FileResponse()
  @Header('Cache-Control', 'private, max-age=86400')
  @Endpoint({
    summary: 'A picture of a print store product',
    description: 'A WebP picture of a product, by the `id` the store gives it.',
    history: history(),
  })
  async getPrintProductPicture(
    @Auth() auth: AuthDto,
    @Param('id') id: string,
    @Query() query: PrintDesignStoreQueryDto,
  ): Promise<StreamableFile> {
    return new StreamableFile(await this.designs.getPicture(auth, id, query), { type: 'image/webp' });
  }

  @Post('designs')
  @Authenticated()
  @Endpoint({
    summary: 'Start a design',
    description:
      'Saves photos and words on the sides of a print store product as a project of the kind `design`. It is listed, opened, trashed and deleted with the projects.',
    history: history(),
  })
  createPrintDesign(@Auth() auth: AuthDto, @Body() dto: PrintDesignCreateDto): Promise<PrintProjectResponseDto> {
    return this.designs.create(auth, dto);
  }

  @Put('designs/:id')
  @Authenticated()
  @Endpoint({
    summary: 'Save a design',
    description:
      'Saves an edit made on `revision`; 409 `revision` when it was saved since. Its proof has to be approved again.',
    history: history(),
  })
  updatePrintDesign(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: PrintDesignUpdateDto,
  ): Promise<PrintProjectResponseDto> {
    return this.designs.update(auth, id, dto);
  }

  @Get('designs/:id/proof')
  @RateLimited(RATE_LIMITS.printProof)
  @Authenticated()
  @FileResponse()
  @Header('Cache-Control', 'private, no-store')
  @Endpoint({
    summary: 'The proof of one side of a design',
    description:
      'One side as the lab will print it, cut at its edge: a WebP picture 900 pixels long. 409 `photos_changed` or `revision` when what was shown is out of date.',
    history: history(),
  })
  async getPrintDesignProof(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Query() query: PrintDesignProofQueryDto,
  ): Promise<StreamableFile> {
    return new StreamableFile(await this.designs.proof(auth, id, query), { type: 'image/webp' });
  }

  @Post('designs/:id/approve')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Endpoint({
    summary: 'Approve the proof of a design',
    description:
      'Only an approved design can be ordered, and it is printed as it was then. 409 `unprintable` while something stops it, `edit_pending` while a photo’s edit is being made, `photos_changed` or `revision` when what was shown is out of date, or `product_changed` when the design has to be saved again first.',
    history: history(),
  })
  approvePrintDesign(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: PrintDesignApproveDto,
  ): Promise<PrintProjectResponseDto> {
    return this.designs.approve(auth, id, dto);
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

  @Get('projects/:id/design')
  @Authenticated()
  @Endpoint({
    summary: 'A photo book or calendar as a design',
    description:
      'Opens one made before the designer with its photos and words where they were. Nothing changes until it is saved with `PUT /prints/designs/{id}`. 409 `unavailable` when the store does not have its size.',
    history: history(),
  })
  getPrintProjectDesign(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Query() query: PrintDesignStoreQueryDto,
  ): Promise<PrintProjectResponseDto> {
    return this.designs.draft(auth, id, query);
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
