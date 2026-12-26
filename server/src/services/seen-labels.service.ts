import { Injectable } from '@nestjs/common';
import { BaseService } from 'src/services/base.service.js';
import { parseEmbedding } from 'src/utils/embedding.js';
import { isSmartSearchEnabled } from 'src/utils/misc.js';

/**
 * FL-1196 "What the AI sees": everyday subjects a library is made of. Each is matched with CLIP as
 * "a photo of …"; the web names them (`frameleaf_magic_seen_<id>`).
 */
export const SEEN_LABELS = {
  people: 'people',
  children: 'children',
  dogs: 'a dog',
  cats: 'a cat',
  birds: 'birds',
  mountains: 'mountains',
  lakes: 'a lake',
  beaches: 'a beach',
  ocean: 'the ocean',
  forests: 'a forest',
  snow: 'snow',
  flowers: 'flowers',
  gardens: 'a garden',
  sunsets: 'a sunset',
  sky: 'the sky and clouds',
  cities: 'a city street',
  buildings: 'buildings',
  homes: 'the inside of a home',
  food: 'food',
  drinks: 'drinks',
  cars: 'a car',
  roads: 'a road trip',
  boats: 'a boat',
  planes: 'an airplane',
  parties: 'a party',
  weddings: 'a wedding',
  concerts: 'a concert',
  sports: 'sports',
  hiking: 'hiking',
  documents: 'a document or screenshot',
  art: 'art',
  night: 'the night sky',
} as const;
export type SeenLabelId = keyof typeof SEEN_LABELS;

/** FL-2454: the two places "Prefer outdoor shots" tells apart when a movie is made. */
const PLACES = { outdoors: 'outdoors in nature or on a street', indoors: 'indoors in a room' } as const;

const cache = new Map<string, Promise<Array<{ id: string; embedding: string }>>>();
const ENCODE_CONCURRENCY = 6;

@Injectable()
export class SeenLabelsService extends BaseService {
  /**
   * The labels as embeddings of the server's current CLIP model, encoded once per model and kept in
   * memory. Undefined when visual search is off or the computer that encodes text doesn't answer, so
   * the report simply goes without the panel.
   */
  labels() {
    return this.encoded('What the AI sees', SEEN_LABELS);
  }

  /** What outdoors and indoors look like to the server's current CLIP model; undefined as for `labels`. */
  async outdoors(): Promise<{ outdoors: number[]; indoors: number[] } | undefined> {
    const places = await this.encoded('Prefer outdoor shots', PLACES);
    const vector = (id: keyof typeof PLACES) => parseEmbedding(places?.find((place) => place.id === id)?.embedding);
    const [outdoors, indoors] = [vector('outdoors'), vector('indoors')];
    return outdoors && indoors ? { outdoors: [...outdoors], indoors: [...indoors] } : undefined;
  }

  private async encoded(
    feature: string,
    phrases: Readonly<Record<string, string>>,
  ): Promise<Array<{ id: string; embedding: string }> | undefined> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    if (!isSmartSearchEnabled(machineLearning)) {
      return undefined;
    }
    const modelName = machineLearning.clip.modelName;
    try {
      const key = `${feature}\u{0}${modelName}\u{0}${await this.machineLearningRepository.clipCacheKey(modelName)}`;
      let labels = cache.get(key);
      if (!labels) {
        labels = this.encode(modelName, phrases);
        cache.set(key, labels);
        labels.catch(() => cache.delete(key));
      }
      return await labels;
    } catch (error) {
      this.logger.warn(`${feature} is unavailable: ${String(error)}`);
      return undefined;
    }
  }

  private async encode(modelName: string, phrases: Readonly<Record<string, string>>) {
    const selection = await this.selectClipTextDestination();
    const entries = Object.entries(phrases);
    const labels: Array<{ id: string; embedding: string }> = [];
    for (let index = 0; index < entries.length; index += ENCODE_CONCURRENCY) {
      const batch = await Promise.all(
        entries.slice(index, index + ENCODE_CONCURRENCY).map(async ([id, phrase]) => ({
          id,
          embedding: await this.machineLearningRepository.encodeText(selection, `a photo of ${phrase}`, {
            modelName,
          }),
        })),
      );
      labels.push(...batch);
    }
    return labels;
  }
}
