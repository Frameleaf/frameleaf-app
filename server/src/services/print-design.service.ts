import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  PrintDesignApproveDto,
  PrintDesignCreateDto,
  PrintDesignProofQueryDto,
  PrintDesignStoreQueryDto,
  PrintDesignStoreResponseDto,
  PrintDesignUpdateDto,
  type PrintProjectResponse,
} from 'src/dtos/print.dto.js';
import { PrintRepository } from 'src/repositories/print.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { PrintCloudService } from 'src/services/print-cloud.service.js';
import { PrintService } from 'src/services/print.service.js';
import { requireElevatedPermission } from 'src/utils/access.js';
import { resolvePrintCountryProfile } from 'src/utils/print-catalogue.js';
import { renderProof } from 'src/utils/print-design-render.js';
import {
  type DesignPages,
  type DesignProduct,
  type PrintDesign,
  designAreas,
  designAssetIds,
  designProblem,
  designProduct,
  isSamePrint,
} from 'src/utils/print-design.js';
import { type PrintPicture } from 'src/utils/print-render.js';

/**
 * FL-2551: one designer for every product of the print store. Frameleaf Cloud says what is sold and how large its
 * sides are; the design is a project (`PrintService` lists, trashes, prices and orders it) and its print file is made
 * here from the photos themselves. What is ordered is exactly the proof that was approved.
 */
@Injectable()
export class PrintDesignService extends BaseService {
  @Inject(PrintService)
  private print!: PrintService;
  @Inject(PrintRepository)
  private printRepository!: PrintRepository;
  @Optional()
  @Inject(PrintCloudService)
  private printCloud?: PrintCloudService;

  private async store(country: string) {
    const store = await this.print.designStore(resolvePrintCountryProfile(country).code);
    if (!store) throw this.print.cloudUnlinkedException();
    return store;
  }

  async getStore(auth: AuthDto, { country }: PrintDesignStoreQueryDto): Promise<PrintDesignStoreResponseDto> {
    this.print.requireUser(auth);
    const store = await this.store(country);
    return {
      ...store,
      products: store.products.map(({ pictures, variants, ...product }) => ({
        ...product,
        canTurn: ['flat', 'card'].includes(product.designer),
        variants: variants.map((variant) => ({
          ...variant,
          areas: designAreas(
            {
              productId: product.id,
              designer: product.designer,
              fileKind: product.fileKind,
              areas: variant.areas,
            },
            false,
          ),
        })),
        pictures: pictures.map(({ id, place }) => ({ id, place })),
      })),
    };
  }

  async getPicture(auth: AuthDto, id: string, { country }: PrintDesignStoreQueryDto): Promise<Buffer> {
    this.print.requireUser(auth);
    const { products } = await this.store(country);
    const picture = products.flatMap(({ pictures }) => pictures).find((candidate) => candidate.id === id);
    if (!picture) throw new NotFoundException('There is no such picture');
    return this.printCloud!.storePicture(picture);
  }

  async create(auth: AuthDto, { country, title, design }: PrintDesignCreateDto): Promise<PrintProjectResponse> {
    this.print.requireUser(auth);
    const product = await this.productOf(design, country);
    await this.requirePhotos(auth, designAssetIds(design));
    const project = await this.printRepository.createProject({
      ownerId: auth.user.id,
      kind: 'design',
      productId: design.productId,
      title: title ?? product.title,
      source: { kind: 'photos', id: null, name: '', left: 0 },
      pages: { design, product } satisfies DesignPages,
    });
    return this.print.mapProject(auth, project);
  }

  /** Saves an edit made on `revision`. What was approved before is not any more. */
  async update(auth: AuthDto, id: string, dto: PrintDesignUpdateDto): Promise<PrintProjectResponse> {
    const stored = await this.open(auth, id, dto.revision);
    const before = stored.pages as DesignPages;
    const product = await this.productOf(dto.design, dto.country, before);
    const had = new Set(designAssetIds(before.design));
    await this.requirePhotos(
      auth,
      designAssetIds(dto.design).filter((photoId) => !had.has(photoId)),
    );
    const updated = await this.printRepository.updateProject(id, dto.revision, {
      title: dto.title,
      productId: dto.design.productId,
      pages: { design: dto.design, product } satisfies DesignPages,
    });
    if (!updated) throw this.changed();
    return this.print.mapProject(auth, updated);
  }

  /** One side as the lab will print it, from the photos as they were shown. */
  async proof(auth: AuthDto, id: string, { side, revision, version }: PrintDesignProofQueryDto): Promise<Buffer> {
    const stored = await this.open(auth, id, revision);
    const { design, product } = stored.pages as DesignPages;
    if (!design.sides[side]) throw new NotFoundException('This design has no such side');
    const allowed = await this.print.designPhotos(auth, designAssetIds(design));
    const photos = new Map<string, PrintPicture>();
    for (const [photoId, { path }] of await this.print.designSources(allowed)) {
      photos.set(photoId, this.print.picture(path, auth.user.id));
    }
    const proof = await renderProof(design, product, side, photos);
    // Looked at afterwards, so an edit that came in while it was drawn is seen too.
    const now = await this.print.designPhotos(auth, designAssetIds(design));
    if (this.print.designVersion(await this.print.designSources(now)) !== version) throw this.photosChanged();
    return proof;
  }

  /** "This is what I want printed": the design and its photos as they were shown, on the product as it is sold now. */
  async approve(auth: AuthDto, id: string, dto: PrintDesignApproveDto): Promise<PrintProjectResponse> {
    const stored = await this.open(auth, id, dto.revision);
    const { design, product } = stored.pages as DesignPages;
    const sold = await this.productOf(design, dto.country);
    if (!isSamePrint(sold, product)) {
      throw new ConflictException({
        message: 'This product changed since the design was saved. Save it again to see the new proof.',
        code: 'product_changed',
      });
    }
    const { issues, photos, sources, version } = await this.print.designState(auth, stored);
    if (issues.some(({ level }) => level === 'stop')) {
      throw new ConflictException({
        message: 'Something in this design has to be changed before it can be printed.',
        code: 'unprintable',
      });
    }
    if (photos.values().some(({ editPending }) => editPending)) {
      throw new ConflictException({
        message: 'The latest edit of a photo is still being made. Try again in a moment.',
        code: 'edit_pending',
      });
    }
    if (version !== dto.version) throw this.photosChanged();
    const approved = await this.printRepository.approveDesign(
      id,
      dto.revision,
      Object.fromEntries([...sources].map(([photoId, source]) => [photoId, source.version])),
    );
    if (!approved) throw this.changed();
    return this.print.mapProject(auth, approved);
  }

  private photosChanged() {
    return new ConflictException({
      message: 'A photo in this design was edited since you opened it. Look at the new proof first.',
      code: 'photos_changed',
    });
  }

  private changed() {
    return new ConflictException({
      message: 'This design changed since you opened it. Reload it to see the latest version.',
      code: 'revision',
    });
  }

  /** A design to work on, still as it was shown. One with a photo only the PIN shows needs the PIN. */
  private async open(auth: AuthDto, id: string, revision: number) {
    this.print.requireUser(auth);
    const stored = await this.print.ownProject(auth, id);
    if (stored.kind !== 'design') throw new NotFoundException('Project not found');
    if (stored.trashedAt) throw new BadRequestException('This project is in the trash');
    if (stored.revision !== revision) throw this.changed();
    const { locked } = await this.print.forSession(auth, stored);
    if (locked) requireElevatedPermission(auth);
    return stored;
  }

  /**
   * The product as it is sold now, which the design has to fit. The product a design was `kept` for stays good when
   * Cloud withdrew it or doesn't answer, so that no edit is lost; ordering asks Cloud again.
   */
  private async productOf(design: PrintDesign, country: string, kept?: DesignPages): Promise<DesignProduct> {
    const own =
      kept?.design.productId === design.productId && kept.design.variantId === design.variantId ? kept.product : null;
    const store = own ? await this.store(country).catch(() => null) : await this.store(country);
    const product = (store && designProduct(store.products, design.productId, design.variantId)) ?? own;
    if (!product) {
      throw new ConflictException({ message: 'This product is not available right now.', code: 'unavailable' });
    }
    const problem = designProblem(design, product);
    if (problem) throw new BadRequestException(problem);
    return product;
  }

  private async requirePhotos(auth: AuthDto, ids: string[]) {
    const photos = await this.print.designPhotos(auth, ids);
    if (photos.size < ids.length) throw new BadRequestException('Not found or no access');
  }
}
