import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  GalleryPrintOrderCreateDto,
  GalleryPrintOrderResponseDto,
  GalleryPrintProductsResponseDto,
  PrintPriceListResponseDto,
  PrintPriceListSaveDto,
  PrintStoreOrdersResponseDto,
  PrintStoreResponseDto,
  PrintStoreShootUpdateDto,
  PrintStoreUpdateDto,
} from 'src/dtos/print-store.dto.js';
import { ApiTag } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { PrintStoreGuard } from 'src/middleware/prints.guard.js';
import { RATE_LIMITS, RateLimited } from 'src/middleware/rate-limit.guard.js';
import { PrintStoreService } from 'src/services/print-store.service.js';
import { UUIDParamDto } from 'src/validation.js';

const history = () => new HistoryBuilder().added('v3');
const GallerySession = ApiHeader({
  name: 'X-Photography-Session',
  required: true,
  schema: { type: 'string', pattern: '^[a-f0-9]{64}$' },
});

/** FL-1069: the Clients print store. Studio routes show costs and margins; gallery routes show the client's price. */
@ApiTags(ApiTag.Prints)
@Controller('photography')
@UseGuards(PrintStoreGuard)
export class PrintStoreController {
  constructor(private service: PrintStoreService) {}

  @Get('print-store')
  @Authenticated()
  @Endpoint({
    summary: 'Your print store',
    description:
      'Whether galleries sell prints, your price lists with each item’s split, and which shoots use which list.',
    history: history(),
  })
  getPrintStore(@Auth() auth: AuthDto): Promise<PrintStoreResponseDto> {
    return this.service.get(auth);
  }

  @Put('print-store')
  @Authenticated()
  @Endpoint({ summary: 'Turn the print store on or off', description: 'For every gallery.', history: history() })
  updatePrintStore(@Auth() auth: AuthDto, @Body() dto: PrintStoreUpdateDto): Promise<PrintStoreResponseDto> {
    return this.service.update(auth, dto);
  }

  @Post('print-store/price-lists')
  @Authenticated()
  @Endpoint({ summary: 'Create a price list', description: 'Your first list is the default.', history: history() })
  createPrintPriceList(@Auth() auth: AuthDto, @Body() dto: PrintPriceListSaveDto): Promise<PrintPriceListResponseDto> {
    return this.service.createPriceList(auth, dto);
  }

  @Put('print-store/price-lists/:id')
  @Authenticated()
  @Endpoint({
    summary: 'Save a price list',
    description: 'Marking it the default unmarks the others.',
    history: history(),
  })
  updatePrintPriceList(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: PrintPriceListSaveDto,
  ): Promise<PrintPriceListResponseDto> {
    return this.service.updatePriceList(auth, id, dto);
  }

  @Delete('print-store/price-lists/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated()
  @Endpoint({
    summary: 'Delete a price list',
    description: 'Shoots that used it follow the default. 409 with code `default` for the default while others exist.',
    history: history(),
  })
  deletePrintPriceList(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.deletePriceList(auth, id);
  }

  @Put('print-store/shoots/:id')
  @Authenticated()
  @Endpoint({
    summary: 'Choose a shoot’s price list',
    description: 'A shoot sells prints only with a price list; null sells none.',
    history: history(),
  })
  updatePrintStoreShoot(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: PrintStoreShootUpdateDto,
  ): Promise<PrintStoreResponseDto> {
    return this.service.setShoot(auth, id, dto);
  }

  @Get('print-store/orders')
  @Authenticated()
  @Endpoint({
    summary: 'Print store orders and earnings',
    description: 'Sales, lab cost, Frameleaf’s fee and what you keep, with every order.',
    history: history(),
  })
  getPrintStoreOrders(@Auth() auth: AuthDto): Promise<PrintStoreOrdersResponseDto> {
    return this.service.getOrders(auth);
  }

  @Get('galleries/:id/print-products')
  @Authenticated({ public: true })
  @GallerySession
  @Endpoint({
    summary: 'Prints a gallery sells',
    description: 'The photos you can order prints of, and the studio’s prices.',
    history: history(),
  })
  getGalleryPrintProducts(
    @Param() { id }: UUIDParamDto,
    @Headers('x-photography-session') session: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<GalleryPrintProductsResponseDto> {
    res.header('Cache-Control', 'private, no-store');
    return this.service.getProducts(id, session);
  }

  @Post('galleries/:id/print-orders')
  @RateLimited(RATE_LIMITS.galleryPrintOrder)
  @Authenticated({ public: true })
  @GallerySession
  @Endpoint({
    summary: 'Order prints from a gallery',
    description:
      'Prices come from the studio’s price list. 409 with code `cloud_unlinked`, `undeliverable`, `unavailable`, `unprintable` or `price_changed`; 402 `declined` and 503 `unreachable` charge nothing.',
    history: history(),
  })
  createGalleryPrintOrder(
    @Param() { id }: UUIDParamDto,
    @Headers('x-photography-session') session: string | undefined,
    @Body() dto: GalleryPrintOrderCreateDto,
  ): Promise<GalleryPrintOrderResponseDto> {
    return this.service.createOrder(id, session, dto);
  }
}
