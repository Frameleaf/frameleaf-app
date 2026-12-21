import wordmark from '../assets/frameleaf-logo-dark.svg';
import symbol from '../assets/frameleaf-symbol.svg';
import type { LogoSet, LogoVariants, Theme } from '../types.js';

const lockup = { light: symbol, dark: wordmark };
const defaultLogos: LogoSet = { stacked: lockup, unstacked: lockup, icon: symbol };

class LogoManager {
  logos = $state<LogoSet>(defaultLogos);

  getLogo(variant: LogoVariants, theme: Theme): string {
    if (variant === 'stacked') {
      return this.logos.stacked[theme];
    }
    if (variant === 'inline') {
      return this.logos.unstacked[theme];
    }
    return this.logos.icon;
  }

  setLogo(logos: LogoSet): void {
    this.logos = logos;
  }

  resetLogos(): void {
    this.logos = defaultLogos;
  }
}

export const logoManager = new LogoManager();
