import { Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { UserMetadataItem } from 'src/types.js';
import { HolidayMessageResponseDto, HolidayMessageUpdateDto } from 'src/dtos/holiday-message.dto.js';
import { MemoryShowLessKind, UserMetadataKey } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { HOLIDAY_PHOTO_COUNT, pickHolidayPhotos } from 'src/utils/holiday-photos.js';

/**
 * FL-2415: the holiday message over the library. It plays once a holiday for each account, whichever
 * device it is seen on, and again only for someone who asked. The client knows the viewer's own date, so
 * it decides whether it is the season and only then asks.
 */
@Injectable()
export class HolidayMessageService extends BaseService {
  async get(auth: AuthDto, year: number): Promise<HolidayMessageResponseDto> {
    const metadata = await this.userRepository.getMetadata(auth.user.id);
    const record = metadata.find(
      (item): item is UserMetadataItem<UserMetadataKey.HolidayMessage> => item.key === UserMetadataKey.HolidayMessage,
    )?.value;
    const seen = record?.year === year;
    const playAgain = seen && record.playAgain;
    if (seen && !playAgain) {
      return { show: false, playAgain, photos: [] };
    }

    // Never Locked or hidden photos, even while the viewer has Locked open: others may be watching.
    const rules = await this.memoryRepository.getShowLess(auth.user.id);
    const valuesOf = (kind: MemoryShowLessKind) => rules.filter((rule) => rule.kind === kind).map(({ value }) => value);
    const find = (from: 'holidays' | 'past-year') =>
      this.memoryRepository.getHolidayCandidates(
        auth.user.id,
        { hiddenContent: auth.suppressedContent },
        {
          personIds: valuesOf(MemoryShowLessKind.Person),
          petIds: valuesOf(MemoryShowLessKind.Pet),
          dates: valuesOf(MemoryShowLessKind.Date),
        },
        from,
      );
    const candidates = await find('holidays');
    let chosen = pickHolidayPhotos(candidates);
    if (chosen.length < HOLIDAY_PHOTO_COUNT) {
      chosen = pickHolidayPhotos([...candidates, ...(await find('past-year'))]);
    }
    const photos = chosen.map(({ id, localDateTime }) => ({ id, takenOn: localDateTime.toISOString().slice(0, 10) }));
    return { show: true, playAgain, photos };
  }

  async update(auth: AuthDto, { year, playAgain }: HolidayMessageUpdateDto): Promise<void> {
    await this.userRepository.upsertMetadata(auth.user.id, {
      key: UserMetadataKey.HolidayMessage,
      value: { year, playAgain },
    });
  }
}
