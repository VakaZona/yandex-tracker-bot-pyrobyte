import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(AppModule);
  app.enableShutdownHooks();
}
bootstrap().catch(error => {
  // Без этого контейнер может остаться запущенным после ошибки конфигурации.
  console.error(error);
  process.exit(1);
});
