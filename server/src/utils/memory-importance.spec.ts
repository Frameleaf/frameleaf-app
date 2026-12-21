import { MemoryType } from 'src/enum.js';
import {
  HIGH_IMPORTANCE_RETENTION_THRESHOLD,
  computePersonSalience,
  recommendStudioTemplate,
  scoreMemoryImportance,
} from 'src/utils/memory-importance.js';

describe('memory-importance', () => {
  describe('computePersonSalience', () => {
    it('ranks heavily photographed, favorited family members higher than occasional faces', () => {
      const closeFamily = computePersonSalience({
        photoCount: 350,
        favoriteCount: 90,
        hasBirthDate: true,
        relationshipCount: 2,
        maxLibraryPhotoCount: 400,
      });
      const acquaintance = computePersonSalience({
        photoCount: 4,
        favoriteCount: 0,
        hasBirthDate: false,
        relationshipCount: 0,
        maxLibraryPhotoCount: 400,
      });

      expect(closeFamily).toBeGreaterThan(0.75);
      expect(acquaintance).toBeLessThan(0.25);
      expect(closeFamily).toBeLessThanOrEqual(1);
    });
  });

  describe('scoreMemoryImportance', () => {
    it('scores multi-day trips with favorites and multiple destinations into hero tier with triptych layout', () => {
      const result = scoreMemoryImportance({
        type: MemoryType.EventStory,
        assetCount: 48,
        favoriteCount: 11,
        dayCount: 6,
        places: ['Kyoto', 'Tokyo'],
        hasLandmark: true,
        startDate: '2025-10-12',
        title: 'Kyoto',
      });

      expect(result.score).toBeGreaterThanOrEqual(78);
      expect(result.tier).toBe('hero');
      expect(result.bentoVariant).toBe('triptych');
      expect(result.templateId).toBe('postcard');
    });

    it('scores small single-day unnamed memories into lower tiers', () => {
      const result = scoreMemoryImportance({
        type: MemoryType.OnThisDay,
        assetCount: 3,
        favoriteCount: 0,
      });

      expect(result.score).toBeLessThan(HIGH_IMPORTANCE_RETENTION_THRESHOLD);
      expect(['standard', 'compact']).toContain(result.tier);
      expect(result.bentoVariant).toBe('standard');
    });

    it('gives saved memories and holidays a strong boost', () => {
      const holiday = scoreMemoryImportance({
        type: MemoryType.EventStory,
        assetCount: 18,
        favoriteCount: 4,
        dayCount: 3,
        holidayKind: 'christmas',
        startDate: '2025-12-24',
        title: 'Christmas 2025',
      });

      expect(holiday.score).toBeGreaterThanOrEqual(HIGH_IMPORTANCE_RETENTION_THRESHOLD);
      expect(holiday.templateId).toBe('cozy-holiday');
    });
  });

  describe('recommendStudioTemplate', () => {
    it('always selects in-memoriam for memorial memories', () => {
      expect(
        recommendStudioTemplate({
          type: MemoryType.Birthday,
          inMemoriam: true,
          title: 'Remembering Grandpa',
        }),
      ).toBe('in-memoriam');
    });

    it('maps alpine, summer, holiday, milestone, and everyday stories cleanly', () => {
      expect(
        recommendStudioTemplate({
          type: MemoryType.EventStory,
          places: ['Banff National Park'],
          dayCount: 4,
        }),
      ).toBe('alpine');
      expect(
        recommendStudioTemplate({
          type: MemoryType.EventStory,
          places: ['Maui'],
          dayCount: 5,
          startDate: '2025-07-12',
        }),
      ).toBe('sunlit-summer');
      expect(
        recommendStudioTemplate({
          type: MemoryType.EventStory,
          holidayKind: 'thanksgiving',
          title: 'Thanksgiving 2025',
        }),
      ).toBe('cozy-holiday');
      expect(
        recommendStudioTemplate({
          type: MemoryType.Birthday,
          title: 'Maya turns 5',
        }),
      ).toBe('milestones');
      expect(
        recommendStudioTemplate({
          type: MemoryType.PetStory,
          subject: 'pet',
        }),
      ).toBe('everyday');
    });
  });
});
