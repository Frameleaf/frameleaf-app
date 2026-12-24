import { ConsoleLogger, Inject, Injectable, Scope } from '@nestjs/common';
import { isLogLevelEnabled } from '@nestjs/common/services/utils/is-log-level-enabled.util';
import { ClsService } from 'nestjs-cls';
import { LogFormat, LogLevel } from 'src/enum.js';
import { noteJobProblem } from 'src/queue/context.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { currentLogContext, persistLogMessage, privateRequestId } from 'src/utils/private-log-runtime.js';

type LogDetails = any;
type MessageSupplier = () => string;

const ORDERED_LEVELS = [
  LogLevel.Verbose,
  LogLevel.Debug,
  LogLevel.Log,
  LogLevel.Warn,
  LogLevel.Error,
  LogLevel.Fatal,
] as const;

enum AnsiColorCode {
  Red = 31,
  Green = 32,
  Yellow = 33,
  Blue = 34,
  MagentaBright = 95,
  CyanBright = 96,
}

let processLabel: string | undefined;
let activeLevels: LogLevel[] = [LogLevel.Log, LogLevel.Warn, LogLevel.Error, LogLevel.Fatal];

export class MyConsoleLogger extends ConsoleLogger {
  private readonly colorActive: boolean;

  constructor(
    private cls: ClsService | undefined,
    options?: { json?: boolean; color?: boolean; context?: string },
  ) {
    super(options?.context || MyConsoleLogger.name, {
      json: options?.json ?? false,
    });
    this.colorActive = !options?.json && Boolean(options?.color);
  }

  protected override printMessages(
    ...[messages, context = '', level = 'log', ...rest]: Parameters<ConsoleLogger['printMessages']>
  ) {
    persistLogMessage(level, context, messages[0]);
    super.printMessages(messages, context, level, ...rest);
  }

  protected override getJsonLogObject(...args: Parameters<ConsoleLogger['getJsonLogObject']>) {
    return { ...super.getJsonLogObject(...args), ...currentLogContext() };
  }

  override isLevelEnabled(level: LogLevel): boolean {
    return isLogLevelEnabled(level, activeLevels);
  }

  override formatContext(context: string): string {
    let label = processLabel ?? '';
    if (context) {
      label = label ? `${label}:${context}` : context;
    }

    const correlationId = this.cls?.getId();
    if (correlationId) {
      label += `~${correlationId}`;
    }

    const requestId = privateRequestId();
    if (requestId) {
      label += ` [req:${requestId}]`;
    }

    if (!label) {
      return '';
    }

    return `${this.colors.yellow(`[${label}]`)} `;
  }

  private readonly colors = {
    red: (text: string) => this.paint(text, AnsiColorCode.Red),
    green: (text: string) => this.paint(text, AnsiColorCode.Green),
    yellow: (text: string) => this.paint(text, AnsiColorCode.Yellow),
    blue: (text: string) => this.paint(text, AnsiColorCode.Blue),
    magentaBright: (text: string) => this.paint(text, AnsiColorCode.MagentaBright),
    cyanBright: (text: string) => this.paint(text, AnsiColorCode.CyanBright),
  };

  private paint(text: string, code: AnsiColorCode): string {
    return this.colorActive ? `\u{1B}[${code}m${text}\u{1B}[39m` : text;
  }
}

@Injectable({ scope: Scope.TRANSIENT })
export class LoggingRepository {
  private readonly sink: MyConsoleLogger;

  constructor(
    @Inject(ClsService) cls: ClsService | undefined,
    @Inject(ConfigRepository) configRepository: ConfigRepository | undefined,
  ) {
    const env = configRepository?.getEnv();
    const disableColor = env?.noColor ?? false;
    const format = env?.logFormat ?? LogFormat.Console;

    this.sink = new MyConsoleLogger(cls, {
      context: LoggingRepository.name,
      json: format === LogFormat.Json,
      color: !disableColor,
    });
  }

  static create(context?: string): LoggingRepository {
    const instance = new LoggingRepository(undefined, undefined);
    if (context) {
      instance.setContext(context);
    }
    return instance;
  }

  setAppName(name: string): void {
    processLabel = name.charAt(0).toUpperCase() + name.slice(1);
  }

  setContext(context: string): void {
    this.sink.setContext(context);
  }

  isLevelEnabled(level: LogLevel): boolean {
    return this.sink.isLevelEnabled(level);
  }

  setLogLevel(level: LogLevel | false): void {
    activeLevels = level ? ORDERED_LEVELS.slice(ORDERED_LEVELS.indexOf(level)) : [];
  }

  getLogLevel(): LogLevel {
    return activeLevels[0] || LogLevel.Fatal;
  }

  verbose(message: string, ...details: LogDetails): void {
    this.write(LogLevel.Verbose, message, details);
  }

  verboseFn(message: MessageSupplier, ...details: LogDetails): void {
    this.writeLazy(LogLevel.Verbose, message, details);
  }

  debug(message: string, ...details: LogDetails): void {
    this.write(LogLevel.Debug, message, details);
  }

  debugFn(message: MessageSupplier, ...details: LogDetails): void {
    this.writeLazy(LogLevel.Debug, message, details);
  }

  log(message: string, ...details: LogDetails): void {
    this.write(LogLevel.Log, message, details);
  }

  warn(message: string, ...details: LogDetails): void {
    noteJobProblem(message);
    this.write(LogLevel.Warn, message, details);
  }

  error(message: string | Error, ...details: LogDetails): void {
    noteJobProblem(message);
    this.write(LogLevel.Error, message, details);
  }

  fatal(message: string, ...details: LogDetails): void {
    this.write(LogLevel.Fatal, message, details);
  }

  deprecate(message: string): void {
    this.warn(`[Deprecated] ${message}`);
  }

  private writeLazy(level: LogLevel, supply: MessageSupplier, details: LogDetails[]): void {
    if (this.sink.isLevelEnabled(level)) {
      this.write(level, supply(), details);
    }
  }

  private write(level: LogLevel, message: string | Error, details: LogDetails[]): void {
    switch (level) {
      case LogLevel.Verbose: {
        this.sink.verbose(message, ...details);
        break;
      }
      case LogLevel.Debug: {
        this.sink.debug(message, ...details);
        break;
      }
      case LogLevel.Log: {
        this.sink.log(message, ...details);
        break;
      }
      case LogLevel.Warn: {
        this.sink.warn(message, ...details);
        break;
      }
      case LogLevel.Error: {
        this.sink.error(message, ...details);
        break;
      }
      case LogLevel.Fatal: {
        this.sink.fatal(message, ...details);
        break;
      }
    }
  }
}
