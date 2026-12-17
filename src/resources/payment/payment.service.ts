import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { EventStatus, PaymentStatus, PaymentType, Prisma } from "@prisma/client";
import { PdfService } from "../../common/services/pdf.service";
import { PrismaService } from "../../common/services/prisma.service";
import { pageParams } from "../../common/utils/pagination.util";
import { MailService } from "../../mail/mail.service";
import { AuditLogService } from "../audit-log/audit-log.service";
import { EventFolderService } from "../event-folder/event-folder.service";
import { CreatePaymentDto, UpdatePaymentDto } from "./dto/payment.dto";

/** Échappe le texte injecté dans le HTML rendu par Puppeteer. */
function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pdfService: PdfService,
    private readonly auditLogService: AuditLogService,
    private readonly mailService: MailService,
    private readonly eventFolderService: EventFolderService,
  ) {}

  // ==================== CRUD ====================

  async create(dto: CreatePaymentDto, user: any) {
    // Verify event folder exists
    const folder = await this.prisma.eventFolder.findUnique({
      where: { id: dto.eventFolderId },
    });
    if (!folder) {
      throw new NotFoundException("Dossier événement introuvable");
    }

    return this.prisma.payment.create({
      data: {
        eventFolderId: dto.eventFolderId,
        userId: folder.userId,
        amount: new Prisma.Decimal(dto.amount),
        type: dto.type,
        status: PaymentStatus.PENDING,
        dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
        proofDocument: dto.proofDocument,
        isRefundable:
          dto.type === PaymentType.CAUTION ? true : dto.isRefundable || false,
        createdBy: user?.id,
      },
      include: {
        eventFolder: {
          select: { id: true, folderNumber: true, status: true },
        },
        user: {
          select: { id: true, email: true, firstName: true, lastName: true },
        },
      },
    });
  }

  async findAll(options?: {
    status?: PaymentStatus;
    type?: PaymentType;
    eventFolderId?: string;
    userId?: string;
    skip?: number;
    take?: number;
  }) {
    const where: Prisma.PaymentWhereInput = {};
    if (options?.status) where.status = options.status;
    if (options?.type) where.type = options.type;
    if (options?.eventFolderId) where.eventFolderId = options.eventFolderId;
    if (options?.userId) where.userId = options.userId;

    const [data, total] = await Promise.all([
      this.prisma.payment.findMany({
        where,
        include: {
          eventFolder: {
            select: {
              id: true,
              folderNumber: true,
              status: true,
              eventType: true,
              schedules: { select: { date: true } },
            },
          },
          user: {
            select: { id: true, email: true, firstName: true, lastName: true },
          },
        },
        orderBy: { createdAt: "desc" },
        ...pageParams(options?.skip, options?.take),
      }),
      this.prisma.payment.count({ where }),
    ]);

    return { data, total };
  }

  async findOne(id: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id },
      include: {
        eventFolder: {
          select: {
            id: true,
            folderNumber: true,
            status: true,
            eventType: true,
            schedules: { select: { date: true } },
            totalTTC: true,
            user: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
                phone: true,
              },
            },
          },
        },
        user: {
          select: { id: true, email: true, firstName: true, lastName: true },
        },
      },
    });

    if (!payment) {
      throw new NotFoundException(`Paiement ${id} introuvable`);
    }
    return payment;
  }

  async update(id: string, dto: UpdatePaymentDto) {
    const payment = await this.findOne(id);

    if (payment.status === PaymentStatus.PAID) {
      throw new BadRequestException(
        "Impossible de modifier un paiement validé",
      );
    }

    return this.prisma.payment.update({
      where: { id },
      data: {
        ...(dto.amount !== undefined && {
          amount: new Prisma.Decimal(dto.amount),
        }),
        ...(dto.proofDocument !== undefined && {
          proofDocument: dto.proofDocument,
        }),
        ...(dto.dueDate !== undefined && {
          dueDate: new Date(dto.dueDate),
        }),
      },
      include: {
        eventFolder: {
          select: { id: true, folderNumber: true, status: true },
        },
      },
    });
  }

  async remove(id: string) {
    const payment = await this.findOne(id);

    if (payment.status === PaymentStatus.PAID) {
      throw new BadRequestException(
        "Impossible de supprimer un paiement validé",
      );
    }

    await this.prisma.payment.delete({ where: { id } });
  }

  async updateProofDocument(id: string, filename: string) {
    return this.prisma.payment.update({
      where: { id },
      data: { proofDocument: filename },
    });
  }

  // ==================== STATUS ====================

  async markAsPaid(id: string, actorId?: string) {
    const payment = await this.findOne(id);

    if (payment.status === PaymentStatus.PAID) {
      throw new BadRequestException("Ce paiement est déjà validé");
    }
    if (payment.eventFolder.status === EventStatus.CANCELLED) {
      throw new BadRequestException(
        "Impossible de valider un paiement sur un dossier annulé",
      );
    }

    const updated = await this.prisma.payment.update({
      where: { id },
      data: {
        status: PaymentStatus.PAID,
        paidAt: new Date(),
      },
      include: {
        eventFolder: {
          select: {
            id: true,
            folderNumber: true,
            status: true,
            user: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    });

    // Audit log (fire-and-forget)
    this.auditLogService
      .create({
        action: "PAYMENT_VALIDATED",
        description: `Paiement ${payment.type} de ${Number(payment.amount).toLocaleString("fr-FR")} XOF marqué comme PAYÉ pour le dossier ${updated.eventFolder.folderNumber}`,
        entityType: "Payment",
        entityId: id,
        folderNumber: updated.eventFolder.folderNumber,
        // Auteur de l'action = le membre du staff qui valide (et non le client)
        userId: actorId || payment.userId || updated.eventFolder.user?.id,
      })
      .catch(() => {});

    // Envoi email de confirmation de paiement (fire-and-forget)
    if (payment.user) {
      this.mailService
        .sendPaymentConfirmation(payment.user, {
          id: payment.id,
          amount: payment.amount,
          type: payment.type,
          paidAt: new Date(),
        })
        .catch((e) =>
          this.logger.error(
            `Envoi confirmation paiement échoué (${id}): ${e.message}`,
          ),
        );
    }

    // Passage automatique en BOOKED lorsque l'acompte est validé sur un
    // dossier en QUOTED. transitionStatus re-valide l'acompte (≥ 50% PAID)
    // et envoie l'email de confirmation de réservation (avec PDF devis).
    if (
      payment.type === PaymentType.ACOMPTE &&
      updated.eventFolder.status === EventStatus.QUOTED
    ) {
      try {
        await this.eventFolderService.transitionStatus(
          updated.eventFolder.id,
          EventStatus.BOOKED,
          actorId,
        );
      } catch (e) {
        this.logger.error(
          `Passage auto en BOOKED échoué pour le dossier ${updated.eventFolder.folderNumber}: ${e.message}`,
        );
      }
    }

    return updated;
  }

  /**
   * Remet « en attente » un paiement validé par erreur. Le dossier recule si
   * le paiement conditionnait son statut (acompte → Devis envoyé, autre → Réservé).
   */
  async unmarkPaid(id: string, actorId?: string) {
    const payment = await this.findOne(id);
    if (payment.status !== PaymentStatus.PAID) {
      throw new BadRequestException("Seul un paiement validé peut être annulé");
    }
    const folderStatus = payment.eventFolder.status;
    if (folderStatus === EventStatus.COMPLETED || folderStatus === EventStatus.CANCELLED) {
      throw new BadRequestException(
        "Impossible d'annuler un paiement sur un dossier terminé ou annulé",
      );
    }
    const back =
      payment.type === PaymentType.ACOMPTE &&
      (folderStatus === EventStatus.BOOKED || folderStatus === EventStatus.READY)
        ? EventStatus.QUOTED
        : folderStatus === EventStatus.READY
          ? EventStatus.BOOKED
          : null;

    const [updated] = await this.prisma.$transaction([
      this.prisma.payment.update({
        where: { id },
        data: { status: PaymentStatus.PENDING, paidAt: null },
      }),
      ...(back
        ? [this.prisma.eventFolder.update({ where: { id: payment.eventFolderId }, data: { status: back } })]
        : []),
    ]);

    this.auditLogService
      .create({
        action: "PAYMENT_UNVALIDATED",
        description: `Paiement ${payment.type} de ${Number(payment.amount).toLocaleString("fr-FR")} XOF remis en attente pour le dossier ${payment.eventFolder.folderNumber}${back ? ` (dossier repassé en ${back})` : ""}`,
        entityType: "Payment",
        entityId: id,
        folderNumber: payment.eventFolder.folderNumber,
        userId: actorId || payment.userId,
      })
      .catch(() => {});

    return updated;
  }

  /** amount absent = remboursement total ; sinon partiel (caution moins la casse). */
  async refund(id: string, actorId?: string, amount?: number) {
    const payment = await this.findOne(id);

    if (payment.status !== PaymentStatus.PAID) {
      throw new BadRequestException(
        "Seuls les paiements validés peuvent être remboursés",
      );
    }
    const total = Number(payment.amount);
    const refunded = amount ?? total;
    if (!(refunded >= 0 && refunded <= total)) {
      throw new BadRequestException(
        `Le montant remboursé doit être compris entre 0 et ${total.toLocaleString("fr-FR")} XOF`,
      );
    }

    const updated = await this.prisma.payment.update({
      where: { id },
      data: {
        status: PaymentStatus.REFUNDED,
        refundedAmount: new Prisma.Decimal(refunded),
        refundedAt: new Date(),
      },
      include: {
        eventFolder: {
          select: { id: true, folderNumber: true, status: true },
        },
      },
    });

    // Audit log (fire-and-forget)
    this.auditLogService
      .create({
        action: "PAYMENT_REFUNDED",
        description: `Remboursement ${payment.type} de ${refunded.toLocaleString("fr-FR")} XOF${refunded < total ? ` (retenue ${(total - refunded).toLocaleString("fr-FR")} XOF)` : ""} pour le dossier ${updated.eventFolder.folderNumber}`,
        entityType: "Payment",
        entityId: id,
        folderNumber: updated.eventFolder.folderNumber,
        // Avant : userId "" → clé étrangère invalide, l'audit échouait en
        // silence et aucun remboursement n'était tracé.
        userId: actorId || payment.userId || payment.eventFolder.user?.id,
      })
      .catch(() => {});

    return updated;
  }

  // ==================== QUERIES ====================

  async getEventFolderPayments(eventFolderId: string) {
    return this.findAll({ eventFolderId });
  }

  async getPendingPayments() {
    return this.findAll({ status: PaymentStatus.PENDING });
  }

  async getUserPayments(userId: string) {
    return this.findAll({ userId });
  }

  // ==================== STATS ====================

  async getStats() {
    const [byStatus, totalRevenue, monthlyRevenue] = await Promise.all([
      this.prisma.payment.groupBy({
        by: ["status"],
        _count: { _all: true },
        _sum: { amount: true },
      }),
      // Chiffre d'affaires : la caution est un dépôt restituable, pas un revenu.
      this.prisma.payment.aggregate({
        where: { status: PaymentStatus.PAID, type: { not: PaymentType.CAUTION } },
        _sum: { amount: true },
      }),
      this.getMonthlyRevenue(
        new Date().getFullYear(),
        new Date().getMonth() + 1,
      ),
    ]);

    return {
      byStatus: byStatus.map((s) => ({
        status: s.status,
        count: s._count._all,
        total: Number(s._sum.amount || 0),
      })),
      totalRevenue: Number(totalRevenue._sum.amount || 0),
      currentMonthRevenue: monthlyRevenue,
    };
  }

  async getMonthlyRevenue(year: number, month: number) {
    const startOfMonth = new Date(year, month - 1, 1);
    const endOfMonth = new Date(year, month, 0, 23, 59, 59);

    const result = await this.prisma.payment.aggregate({
      where: {
        status: PaymentStatus.PAID,
        type: { not: PaymentType.CAUTION },
        paidAt: { gte: startOfMonth, lte: endOfMonth },
      },
      _sum: { amount: true },
      _count: { _all: true },
    });

    return {
      year,
      month,
      revenue: Number(result._sum.amount || 0),
      count: result._count._all,
    };
  }

  async getYearlyRevenue(year: number) {
    const months = await Promise.all(
      Array.from({ length: 12 }, (_, i) => this.getMonthlyRevenue(year, i + 1)),
    );
    return {
      year,
      months,
      total: months.reduce((sum, m) => sum + m.revenue, 0),
    };
  }

  // ==================== INVOICE PDF ====================

  async generateInvoicePdf(id: string): Promise<Buffer> {
    const payment = await this.findOne(id);
    const folder = payment.eventFolder;
    const client = folder.user;

    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@300;400;500;600&family=Montserrat:wght@400;500;600&display=swap" rel="stylesheet">
        <!-- Charte du frontoffice (globals.css), comme pdf/quote.hbs -->
        <style>
          body { font-family: Montserrat, 'Helvetica Neue', Arial, sans-serif; font-variant-numeric: lining-nums; padding: 40px; color: #1a1610; background: #fdfaf5; font-size: 12.5px; }
          .header { text-align: center; margin-bottom: 30px; padding-bottom: 18px; border-bottom: 2px solid #b89140; }
          .header h1 { margin: 0 0 6px; }
          .header p { font-size: 10px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.22em; color: #8a6a2b; margin: 0; }
          .info { display: flex; justify-content: space-between; margin: 20px 0; }
          .info div { flex: 1; }
          table { width: 100%; border-collapse: collapse; margin: 20px 0; }
          th { background: #1a1610; color: #d7b673; padding: 9px 14px; text-align: left; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; }
          td { padding: 8px 14px; border-bottom: 1px solid rgba(184, 145, 64, 0.18); }
          .total { text-align: right; font-family: 'Cormorant Garamond', Georgia, serif; font-size: 24px; font-weight: 500; margin-top: 20px; }
          .footer { text-align: center; margin-top: 40px; font-size: 11px; color: #7a6d5c; }
        </style>
      </head>
      <body>
        <div class="header">
          <h1><img src="https://pavillonleslys.ci/images/logo.svg" alt="Pavillon Les Lys" width="230"></h1>
          <p>Facture / Reçu de paiement</p>
        </div>
        <div class="info">
          <div>
            <strong>Client:</strong><br>
            ${escapeHtml(client.firstName)} ${escapeHtml(client.lastName)}<br>
            ${escapeHtml(client.email)}<br>
            ${escapeHtml(client.phone)}
          </div>
          <div style="text-align: right;">
            <strong>Dossier:</strong> ${escapeHtml(folder.folderNumber)}<br>
            <strong>Date:</strong> ${new Date(payment.paidAt || payment.createdAt).toLocaleDateString("fr-FR")}<br>
            <strong>Statut:</strong> ${payment.status}
          </div>
        </div>
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th>Montant</th>
              <th>Statut</th>
              <th>Date</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>${payment.type}</td>
              <td>${Number(payment.amount).toLocaleString("fr-FR")} XOF</td>
              <td>${payment.status}</td>
              <td>${new Date(payment.paidAt || payment.createdAt).toLocaleDateString("fr-FR")}</td>
            </tr>
          </tbody>
        </table>
        <div class="total">
          Total : ${Number(payment.amount).toLocaleString("fr-FR")} XOF
        </div>
        <div class="footer">
          <p>Pavillon Les Lys — Salle de réception 450m²</p>
        </div>
      </body>
      </html>
    `;

    return this.pdfService.generatePdf(html);
  }
}
