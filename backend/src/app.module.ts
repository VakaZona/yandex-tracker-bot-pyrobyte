import { Module } from '@nestjs/common';
import { TrackerService } from './tracker.service';
import { TelegramBotService } from './telegram-bot.service';

@Module({ providers: [TrackerService, TelegramBotService] })
export class AppModule {}
