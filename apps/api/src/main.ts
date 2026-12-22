import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const port = Number(process.env.PORT ?? 3000);
  // Local development only: bind the API to loopback, not to all interfaces.
  await app.listen(port, '127.0.0.1');
}

void bootstrap();
