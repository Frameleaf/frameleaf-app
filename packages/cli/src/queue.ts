import * as fastq from 'fastq';
import { uniqueId } from 'lodash-es';

export type TaskStatus = 'idle' | 'processing' | 'succeeded' | 'failed';

export type Task<T, R> = {
  readonly id: string;
  status: TaskStatus;
  data: T;
  error: unknown;
  count: number;
  result: R | undefined;
};

export type QueueOptions = {
  verbose?: boolean;
  concurrency?: number;
  retry?: number;
};

export type ComputedQueueOptions = Required<QueueOptions>;

export const defaultQueueOptions: ComputedQueueOptions = {
  concurrency: 1,
  retry: 0,
  verbose: false,
};

/**
 * Bounded-concurrency in-memory task queue backed by `fastq` with per-task state tracking and retries.
 */
export class Queue<T, R> {
  private readonly runner: fastq.queueAsPromised<string, Task<T, R>>;
  private readonly taskMap = new Map<string, Task<T, R>>();
  readonly options: ComputedQueueOptions;
  readonly worker: (data: T) => Promise<R>;

  constructor(worker: (data: T) => Promise<R>, options?: QueueOptions) {
    this.options = { ...defaultQueueOptions, ...options };
    this.worker = worker;
    this.runner = fastq.promise((taskId: string) => this.execute(this.getTask(taskId)), this.options.concurrency);
  }

  get tasks(): Task<T, R>[] {
    return this.taskMap.values().toArray();
  }

  getTask(id: string): Task<T, R> {
    const found = this.taskMap.get(id);
    if (!found) {
      throw new Error(`Task with id ${id} not found`);
    }
    return found;
  }

  drained(): Promise<void> {
    return this.runner.drained();
  }

  async push(data: T): Promise<Task<T, R>> {
    const id = uniqueId();
    const record: Task<T, R> = {
      id,
      status: 'idle',
      data,
      error: undefined,
      count: 0,
      result: undefined,
    };
    this.taskMap.set(id, record);
    return this.runner.push(id);
  }

  private async execute(task: Task<T, R>): Promise<Task<T, R>> {
    for (;;) {
      task.count += 1;
      task.error = undefined;
      task.status = 'processing';
      if (this.options.verbose) {
        console.log('[task] processing:', task);
      }

      try {
        task.result = await this.worker(task.data);
        task.status = 'succeeded';
        if (this.options.verbose) {
          console.log('[task] succeeded:', task);
        }
        return task;
      } catch (error) {
        task.error = error;
        task.status = 'failed';
        if (this.options.verbose) {
          console.log('[task] failed:', task);
        }
        if (this.options.retry > 0 && task.count < this.options.retry) {
          if (this.options.verbose) {
            console.log('[task] retry:', task);
          }
          continue;
        }
        return task;
      }
    }
  }
}
