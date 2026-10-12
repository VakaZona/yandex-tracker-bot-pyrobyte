import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { Context, Markup, Telegraf } from 'telegraf';
import { Report, ReportPeriod, TrackerRateLimitException, TrackerService } from './tracker.service';

const BUTTONS: Record<string, ReportPeriod> = {
  'Получить отчёт за сегодня': 'today',
  'Получить отчёт за текущую неделю': 'week',
  'Получить отчёт за текущий месяц': 'month',
};

@Injectable()
export class TelegramBotService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(TelegramBotService.name);
  private readonly token = process.env.TELEGRAM_BOT_TOKEN;
  private readonly allowedUserId = process.env.TELEGRAM_ALLOWED_USER_ID;
  private bot?: Telegraf;

  constructor(private readonly tracker: TrackerService) {}

  async onModuleInit(): Promise<void> {
    if (!this.token) throw new Error('Не задан TELEGRAM_BOT_TOKEN.');
    if (!this.allowedUserId || !/^\d+$/.test(this.allowedUserId)) {
      throw new Error('Задайте числовой TELEGRAM_ALLOWED_USER_ID.');
    }

    this.bot = new Telegraf(this.token);
    this.bot.use(async (ctx, next) => {
      if (String(ctx.from?.id) !== this.allowedUserId) {
        await ctx.reply('Доступ к этому боту запрещён.');
        return;
      }
      return next();
    });
    this.bot.start(ctx => ctx.reply('Выберите период для отчёта.', this.menu()));
    this.bot.command('menu', ctx => ctx.reply('Выберите период для отчёта.', this.menu()));
    this.bot.on('text', async ctx => {
      const period = BUTTONS[ctx.message.text];
      if (!period) {
        await ctx.reply('Используйте кнопки меню.', this.menu());
        return;
      }
      await ctx.sendChatAction('typing');
      try {
        const report = await this.tracker.report(period);
        await this.sendReport(ctx, this.formatReport(report));
      } catch (error) {
        this.logger.error('Не удалось сформировать отчёт.', error instanceof Error ? error.stack : String(error));
        await ctx.reply(error instanceof TrackerRateLimitException
          ? error.message
          : 'Не удалось получить данные из Tracker. Попробуйте ещё раз позже; если ошибка повторяется, проверьте настройки.', this.menu());
      }
    });
    this.bot.catch((error) => this.logger.error('Ошибка Telegram-бота.', error));
    await this.bot.launch({ dropPendingUpdates: true });
    this.logger.log('Telegram-бот запущен.');
  }

  async onApplicationShutdown(): Promise<void> {
    this.bot?.stop('application shutdown');
  }

  private menu() {
    return Markup.keyboard([
      ['Получить отчёт за сегодня'],
      ['Получить отчёт за текущую неделю'],
      ['Получить отчёт за текущий месяц'],
    ]).resize();
  }

  private async sendReport(ctx: Context, text: string): Promise<void> {
    const parts = this.splitMessage(text);
    for (const [index, part] of parts.entries()) {
      await ctx.reply(part, { parse_mode: 'HTML', ...(index === parts.length - 1 ? this.menu() : {}) });
    }
  }

  private splitMessage(text: string): string[] {
    const limit = 4_000;
    if (text.length <= limit) return [text];
    const parts: string[] = [];
    let part = '';
    for (const line of text.split('\n')) {
      if (part && part.length + line.length + 1 > limit) {
        parts.push(part);
        part = line;
      } else {
        part += `${part ? '\n' : ''}${line}`;
      }
    }
    if (part) parts.push(part);
    return parts;
  }

  private formatReport(report: Report): string {
    const lines = [
      `<b>${report.title}</b>`,
      `${this.formatDate(report.from)} — ${this.formatDate(report.to)}`,
      '',
      `<b>Итого: ${this.formatMinutes(report.totalMinutes)}</b> из ${this.formatMinutes(report.targetMinutes)}`,
    ];
    if (!report.days.length) return [...lines, '', 'Записей за этот период нет.'].join('\n');

    for (const day of report.days) {
      lines.push('', `<b>${this.formatDate(day.date)} — ${this.formatMinutes(day.totalMinutes)}</b>`);
      for (const item of day.items) {
        lines.push(`• <code>${this.escapeHtml(item.issueKey)}</code> — ${this.escapeHtml(item.issueName)}: ${this.formatMinutes(item.minutes)}`);
      }
    }
    return lines.join('\n');
  }

  private formatDate(value: string): string {
    return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })
      .format(new Date(`${value}T12:00:00Z`));
  }

  private formatMinutes(minutes: number): string {
    const hours = Math.floor(minutes / 60);
    const remainder = minutes % 60;
    return remainder ? `${hours} ч ${remainder} мин` : `${hours} ч`;
  }

  private escapeHtml(value: string): string {
    return value.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]!);
  }
}
