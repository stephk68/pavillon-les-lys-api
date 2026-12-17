import { MailerModule } from "@nestjs-modules/mailer";
import { HandlebarsAdapter } from "@nestjs-modules/mailer/dist/adapters/handlebars.adapter";
import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { join } from "path";
import { MailService } from "./mail.service";

@Module({
  imports: [
    MailerModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: async (configService: ConfigService) => ({
        transport: {
          host: configService.get("MAIL_HOST"),
          port: Number(configService.get("MAIL_PORT")),
          secure: Number(configService.get("MAIL_PORT")) === 465, // true for 465 (SSL/TLS), false otherwise
          auth: {
            user: configService.get("MAIL_USER"),
            pass: configService.get("MAIL_PASSWORD"),
          },
        },
        defaults: {
          from: configService.get("MAIL_FROM"),
        },
        template: {
          dir: join(__dirname, "templates"),
          // eq : utilisé par event-reminder.hbs (rappels J-21 / J-14)
          adapter: new HandlebarsAdapter({ eq: (a: unknown, b: unknown) => a === b }),
          options: {
            strict: true,
          },
        },
      }),
      inject: [ConfigService],
    }),
  ],
  providers: [MailService],
  exports: [MailService],
})
export class MailModule {}
