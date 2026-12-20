import { Injectable } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob, CronTime } from 'cron';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

interface CronJobIdentifier {
  name: string;
  start?: boolean;
}

export type CronCreate = CronJobIdentifier & {
  expression: string;
  onTick: () => void;
};

export type CronUpdate = CronJobIdentifier & {
  expression?: string;
};

@Injectable()
export class CronRepository {
  private activeTimeZone?: string;
  private readonly registeredJobs = new Set<string>();

  constructor(
    private schedulerRegistry: SchedulerRegistry,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(CronRepository.name);
  }

  create({ name, expression, onTick, start = true }: CronCreate): void {
    const job = CronJob.from<null, null>({
      cronTime: expression,
      onTick,
      start,
      unrefTimeout: true,
      timeZone: this.activeTimeZone,
    });

    try {
      this.schedulerRegistry.addCronJob(name, job);
      this.registeredJobs.add(name);
    } catch (error) {
      void job.stop();
      throw error;
    }
  }

  update({ name, expression, start }: CronUpdate): void {
    const job = this.schedulerRegistry.getCronJob(name);

    if (expression) {
      job.setTime(new CronTime(expression, this.activeTimeZone));
    }

    if (start === true) {
      job.start();
    } else if (start === false) {
      void job.stop();
    }
  }

  setTimeZone(zone: string): void {
    const normalized = zone || undefined;
    if (normalized === this.activeTimeZone) {
      return;
    }

    this.activeTimeZone = normalized;

    for (const jobName of this.registeredJobs) {
      if (!this.schedulerRegistry.doesExist('cron', jobName)) {
        continue;
      }

      const job = this.schedulerRegistry.getCronJob(jobName);
      const sourceExpression = job.cronTime.source;
      if (typeof sourceExpression === 'string') {
        job.setTime(new CronTime(sourceExpression, normalized));
      }
    }

    this.logger.log(`Schedules follow ${normalized ?? "the computer's own time zone"}`);
  }
}
