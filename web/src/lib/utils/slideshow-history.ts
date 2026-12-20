export type SlideshowItem = { id: string };

export class SlideshowHistory {
  private entries: SlideshowItem[] = [];
  private cursor = 0;

  constructor(private readonly onChange: (asset: SlideshowItem) => void) {}

  reset(): void {
    this.entries = [];
    this.cursor = 0;
  }

  queue(asset: SlideshowItem): void {
    this.entries.push(asset);
    // Advance the cursor only when it was already positioned on the previous tail item.
    if (this.cursor === this.entries.length - 2) {
      this.cursor += 1;
    }
  }

  next(): boolean {
    return this.seek(this.cursor + 1);
  }

  previous(): boolean {
    return this.seek(this.cursor - 1);
  }

  private seek(targetIndex: number): boolean {
    if (targetIndex < 0 || targetIndex >= this.entries.length) {
      return false;
    }
    this.cursor = targetIndex;
    this.onChange(this.entries[targetIndex]);
    return true;
  }
}
