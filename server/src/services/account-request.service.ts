import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  AccountRequestApproveDto,
  AccountRequestCreateDto,
  AccountRequestResponseDto,
} from 'src/dtos/account-request.dto.js';
import { AlbumUserRole, NotificationLevel, NotificationType } from 'src/enum.js';
import { AccountRequest, AccountRequestRepository } from 'src/repositories/account-request.repository.js';
import { AlbumService } from 'src/services/album.service.js';
import { BaseService } from 'src/services/base.service.js';
import { UserAdminService } from 'src/services/user-admin.service.js';
import { AccountKind } from 'src/utils/account-kind.js';
import { asDateTimeString } from 'src/utils/date.js';
import { renderSystemNotification } from 'src/utils/notification-locale.js';

const NOT_WAITING = 'This request was already approved or declined';
/** FL-814: a child account needs adult guardians, which an approval does not choose. */
const NO_CHILD = 'A child account needs guardians. Approve a member account, then change it from Users';
const LINK_FAILED = 'The account was made, but its password link could not be emailed. Send a new link from Users';
const ADMINS_ONLY = 'Only an administrator can answer account requests';

/** The admin guard already refuses everyone else; this keeps the service safe wherever it is called from. */
const requireAdmin = (auth: AuthDto) => {
  if (!auth.user.isAdmin) {
    throw new ForbiddenException(ADMINS_ONLY);
  }
};

const mapRequest = (request: AccountRequest): AccountRequestResponseDto => ({
  id: request.id,
  name: request.name,
  email: request.email,
  message: request.message,
  createdAt: asDateTimeString(request.createdAt),
});

/**
 * FL-876: when an administrator allows it (`server.accountRequests`), a visitor asks for an account from the
 * sign-in page with their name, email and an optional message, and never a password. Nothing is made until an
 * administrator approves: approving makes one account with the kind and space they choose (never an
 * administrator) and emails the person the FL-538 link to choose their own password. Declining sends nothing.
 *
 * The answer to the person asking is the same whatever happened: a new request, one already waiting for that
 * address, or an address that already has an account all answer alike, in the same time.
 */
@Injectable()
export class AccountRequestService extends BaseService {
  @Inject(AccountRequestRepository)
  private accountRequestRepository!: AccountRequestRepository;

  /** Approving makes the account the way an administrator adding someone does, password link included. */
  @Inject(UserAdminService)
  private userAdminService!: UserAdminService;

  /** Shared spaces chosen while approving are offered as an invitation, as the space's owner would. */
  @Inject(AlbumService)
  private albumService!: AlbumService;

  async create(dto: AccountRequestCreateDto): Promise<void> {
    const { server } = await this.getConfig({ withCache: false });
    if (!server.accountRequests) {
      throw new NotFoundException();
    }
    const request = await this.accountRequestRepository.create({
      name: dto.name,
      email: dto.email,
      message: dto.message || null,
    });
    if (request) {
      // not awaited: telling the administrators must not make a new request slower to answer than a repeated one
      void this.notifyAdmins(request);
    }
  }

  async getWaiting(auth: AuthDto): Promise<AccountRequestResponseDto[]> {
    requireAdmin(auth);
    const requests = await this.accountRequestRepository.getWaiting();
    return requests.map((request) => mapRequest(request));
  }

  async approve(auth: AuthDto, id: string, dto: AccountRequestApproveDto): Promise<void> {
    requireAdmin(auth);
    if (dto.accountKind === AccountKind.Child) {
      throw new BadRequestException(NO_CHILD);
    }
    // the request stays locked while the account is made, so approving twice never makes two
    const approved = await this.accountRequestRepository.approve(id, auth.user.id, (request) =>
      this.makeAccount(auth, request, dto),
    );
    if (!approved) {
      throw new BadRequestException(NOT_WAITING);
    }
    const { userId, finished } = approved;

    for (const spaceId of new Set(dto.spaceIds)) {
      try {
        await this.albumService.addUsers(auth, spaceId, {
          albumUsers: [{ userId, role: AlbumUserRole.Editor }],
        });
      } catch (error) {
        // the account is made; a space that could not be offered can be shared from the space itself
        this.logger.warn(`Could not invite a newly approved account to space ${spaceId}: ${error}`);
      }
    }
    if (!finished) {
      throw new InternalServerErrorException(LINK_FAILED);
    }
  }

  /**
   * The account is saved on its own, before its password link is made and emailed. When a later step fails the
   * account is already there, so the request counts as approved (`finished` is false) rather than waiting for an
   * approval that could only be refused because the address is taken.
   */
  private async makeAccount(auth: AuthDto, request: AccountRequest, dto: AccountRequestApproveDto) {
    const existing = await this.userRepository.getByEmail(request.email, { withDeleted: true });
    try {
      const user = await this.userAdminService.create(auth, {
        name: request.name,
        email: request.email,
        password: '',
        passwordLink: true,
        accountKind: dto.accountKind ?? AccountKind.Standard,
        ...(dto.quotaSizeInBytes === undefined ? {} : { quotaSizeInBytes: dto.quotaSizeInBytes }),
        // approving never makes an administrator; that is chosen later, from Users
        isAdmin: false,
      });
      return { userId: user.id, finished: true };
    } catch (error) {
      const made = existing ? undefined : await this.userRepository.getByEmail(request.email);
      if (!made) {
        throw error;
      }
      this.logger.error(`Made an account for request ${request.id}, but could not finish setting it up: ${error}`);
      return { userId: made.id, finished: false };
    }
  }

  async decline(auth: AuthDto, id: string): Promise<void> {
    requireAdmin(auth);
    const declined = await this.accountRequestRepository.decline(id, auth.user.id);
    if (!declined) {
      throw new BadRequestException(NOT_WAITING);
    }
  }

  private async notifyAdmins(request: AccountRequest) {
    try {
      const args = { name: request.name };
      const text = renderSystemNotification({ version: 1, key: 'account-request-admin', args }, 'en', {
        title: '',
        body: '',
      });
      await this.eventRepository.emit('AdminNotify', {
        type: NotificationType.SystemMessage,
        level: NotificationLevel.Info,
        title: text.title,
        description: text.body,
        systemTemplate: { version: 1, key: 'account-request-admin', args },
      });
    } catch (error) {
      this.logger.warn(`Could not tell the administrators about an account request: ${error}`);
    }
  }
}
