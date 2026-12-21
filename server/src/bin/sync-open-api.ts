#!/usr/bin/env node
process.env.DB_URL ??= 'postgres://postgres:postgres@localhost:5432/frameleaf';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ApiModule } from 'src/app.module.js';
import { useSwagger } from 'src/utils/misc.js';

const exportOpenApiSpec = async (): Promise<void> => {
  const app = await NestFactory.create<NestExpressApplication>(ApiModule, { preview: true });
  useSwagger(app, { write: true });
  await app.close();
};

exportOpenApiSpec()
  .then(() => {
    console.log('Done');
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    console.log('Something went wrong');
    process.exit(1);
  });
