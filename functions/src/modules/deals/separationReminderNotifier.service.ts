import nodemailer from 'nodemailer';
import { db } from '../../lib/admin';
import { env } from '../../config/env';
import { logger } from '../../utils/logger';
import { normalizePhone } from '../../utils/phone';
import { getYcloudClientForCompany } from '../../integrations/ycloud/ycloud.client';
import { getYcloudConfigForCompany } from '../companies/channelCredentials.repository';
import { advisorWhatsappBridgeClient } from '../../integrations/advisorWhatsapp/advisorWhatsappBridge.client';
import { sendAdvisorPush } from '../messages/pushNotifications.service';
import { INVENTORY_PROJECT_NAMES } from '../inventory/inventory.logic';
import { formatCivilDateEs, formatPesosCol, type SeparationDueNotice } from './separationProgress';
import type { Deal } from './deals.types';

export interface SeparationReminderResult {
  pushSent: boolean;
  whatsappSent: boolean;
  whatsappVia: 'ycloud_template' | 'qr_bridge' | 'none';
  emailSent: boolean;
}

function cleanText(val: unknown, maxLen = 100): string {
  const s = typeof val === 'string' ? val.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim() : '';
  return s.slice(0, maxLen);
}

function formatLotSummary(deal: Deal): string {
  if (!deal.lot) return 'Sin lote asignado';
  const project = INVENTORY_PROJECT_NAMES[deal.lot.projectId] ?? deal.lot.projectId;
  const parts = [project, deal.lot.sector, `Lote ${deal.lot.lotNumber}`].filter(Boolean);
  return parts.join(' · ');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

async function getAdvisorContact(companyId: string, advisorId: string): Promise<{
  displayName: string;
  phone: string | null;
  email: string | null;
}> {
  const companyRef = db.collection('companies').doc(companyId);
  const userSnap = await companyRef.collection('users').doc(advisorId).get();
  const userData = userSnap.data();

  const displayName = cleanText(userData?.displayName, 60) || cleanText(userData?.email, 60) || 'Asesor Comercial';
  let phone = cleanText(userData?.phone, 30) || null;

  if (!phone) {
    const connSnap = await companyRef.collection('advisorWhatsappConnections').doc(advisorId).get();
    phone = cleanText(connSnap.data()?.phone, 30) || null;
  }

  const emailRaw = typeof userData?.email === 'string' ? userData.email.trim() : '';
  const email = emailRaw && emailRaw.includes('@') ? emailRaw : null;

  return { displayName, phone, email };
}

/**
 * Envía al asesor vendedor el recordatorio de vencimiento de separación (1 día antes)
 * por Push, WhatsApp (plantilla oficial YCloud `vencimiento_separacion_asesor` con respaldo QR) y correo.
 */
export async function notifyAdvisorSeparationDueTomorrow(params: {
  companyId: string;
  deal: Deal;
  due: SeparationDueNotice;
}): Promise<SeparationReminderResult> {
  const { companyId, deal, due } = params;
  const advisorId = deal.advisorId;
  if (!advisorId) {
    return { pushSent: false, whatsappSent: false, whatsappVia: 'none', emailSent: false };
  }

  const [advisor, leadSnap] = await Promise.all([
    getAdvisorContact(companyId, advisorId),
    db.collection('companies').doc(companyId).collection('leads').doc(deal.leadId).get(),
  ]);

  const leadData = leadSnap.data() as { name?: string; phone?: string } | undefined;
  const clientName = cleanText(
    deal.buyerNames?.length ? deal.buyerNames.join(', ') : (leadData?.name || 'Cliente'),
    60,
  ) || 'Cliente';
  const clientPhone = cleanText(leadData?.phone, 30) || 'Sin teléfono';
  const lotSummary = cleanText(formatLotSummary(deal), 80);
  const dueDateLabel = `mañana ${formatCivilDateEs(due.dueDate)}`;
  const pendingStr = formatPesosCol(due.pendingForDate);
  const totalStr = formatPesosCol(due.requiredTotal);
  const paidStr = formatPesosCol(due.paidTotal);
  const valueSummary = cleanText(
    due.paidTotal > 0
      ? `${pendingStr} (abonado ${paidStr} de ${totalStr})`
      : `${pendingStr} (de ${totalStr} pactados)`,
    80,
  );

  const dealUrl = `${env.appBaseUrl()}/dashboard/deals/${deal.id}?tab=soportes`;
  const dealPath = `/dashboard/deals/${deal.id}?tab=soportes`;

  let pushSent = false;
  let whatsappSent = false;
  let whatsappVia: SeparationReminderResult['whatsappVia'] = 'none';
  let emailSent = false;

  // 1. Push notification
  try {
    await sendAdvisorPush(companyId, advisorId, {
      title: `⏳ Separación vence mañana · ${lotSummary}`,
      body: `${clientName}: pendiente ${pendingStr}. Recuérdale el pago y sube el soporte.`,
      url: dealPath,
      type: 'separation_due_reminder',
      leadId: deal.leadId,
    });
    pushSent = true;
  } catch (err) {
    logger.warn('[SeparationReminder] Push falló (best-effort)', {
      companyId,
      dealId: deal.id,
      advisorId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // 2. WhatsApp al asesor: prioridad plantilla YCloud, respaldo puente QR
  if (advisor.phone) {
    const cleanPhone = normalizePhone(advisor.phone);
    try {
      const cfg = await getYcloudConfigForCompany(companyId);
      if (!cfg.apiKey) throw new Error('YCloud no configurado');

      const client = await getYcloudClientForCompany(companyId);
      const templateName = env.separationReminderTemplate();
      await client.sendTemplate(cleanPhone, templateName, 'es', [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: advisor.displayName },
            { type: 'text', text: dueDateLabel },
            { type: 'text', text: lotSummary },
            { type: 'text', text: valueSummary },
            { type: 'text', text: clientName },
            { type: 'text', text: clientPhone },
          ],
        },
      ]);
      whatsappSent = true;
      whatsappVia = 'ycloud_template';
      logger.info('[SeparationReminder] Plantilla WhatsApp enviada al asesor', {
        companyId,
        dealId: deal.id,
        advisorId,
        templateName,
        dueDate: due.dueDate,
      });
    } catch (ycloudErr) {
      logger.warn('[SeparationReminder] Plantilla YCloud no enviada (posible plantilla aún sin aprobar)', {
        companyId,
        dealId: deal.id,
        advisorId,
        error: ycloudErr instanceof Error ? ycloudErr.message : String(ycloudErr),
      });

      if (advisorWhatsappBridgeClient.configured()) {
        try {
          const msg =
            `⏳ *RECORDATORIO DE SEPARACIÓN (VENCE MAÑANA)*\n\n` +
            `Hola *${advisor.displayName}*, mañana *${formatCivilDateEs(due.dueDate)}* vence el pago de separación:\n\n` +
            `🏡 *Lote:* ${lotSummary}\n` +
            `💰 *Valor pendiente:* ${valueSummary}\n` +
            `👤 *Cliente:* ${clientName}\n` +
            `📞 *Teléfono:* ${clientPhone}\n\n` +
            `Por favor recuérdale al cliente realizar el pago y sube el soporte aquí:\n${dealUrl}`;

          await advisorWhatsappBridgeClient.sendMessage({
            companyId,
            advisorId,
            to: cleanPhone,
            content: msg,
          });
          whatsappSent = true;
          whatsappVia = 'qr_bridge';
        } catch (bridgeErr) {
          logger.warn('[SeparationReminder] Puente QR tampoco disponible', {
            companyId,
            dealId: deal.id,
            advisorId,
            error: bridgeErr instanceof Error ? bridgeErr.message : String(bridgeErr),
          });
        }
      }
    }
  }

  // 3. Correo electrónico (SMTP)
  if (advisor.email && env.mailConfigured()) {
    try {
      const transporter = nodemailer.createTransport({
        host: env.smtpHost(),
        port: env.smtpPort(),
        secure: env.smtpSecure(),
        auth: {
          user: env.smtpUser(),
          pass: env.smtpPass(),
        },
      });

      const html = `<!doctype html>
<html lang="es">
  <body style="margin:0;background:#0b0b0f;font-family:Arial,Helvetica,sans-serif;color:#f4f4f5;padding:24px;">
    <div style="max-width:560px;margin:0 auto;background:#141419;border:1px solid #27272a;border-radius:14px;padding:24px;">
      <p style="margin:0 0 8px;font-size:12px;font-weight:bold;color:#34d399;text-transform:uppercase;">Recordatorio de separación</p>
      <h2 style="margin:0 0 16px;font-size:18px;color:#ffffff;">Mañana vence el pago de separación</h2>
      <p style="margin:0 0 16px;font-size:14px;color:#d4d4d8;">Hola <strong>${escapeHtml(advisor.displayName)}</strong>, recuerda contactar al cliente para gestionar el pago antes del vencimiento:</p>
      <div style="background:#09090b;border:1px solid #27272a;border-radius:10px;padding:14px;font-size:13px;line-height:1.7;">
        <div><strong>Lote:</strong> ${escapeHtml(lotSummary)}</div>
        <div><strong>Vence:</strong> ${escapeHtml(formatCivilDateEs(due.dueDate))}</div>
        <div><strong>Valor pendiente:</strong> ${escapeHtml(valueSummary)}</div>
        <div><strong>Cliente:</strong> ${escapeHtml(clientName)}</div>
        <div><strong>Teléfono:</strong> ${escapeHtml(clientPhone)}</div>
      </div>
      <div style="margin-top:20px;">
        <a href="${escapeHtml(dealUrl)}" style="display:inline-block;background:#059669;color:#ffffff;text-decoration:none;font-weight:bold;font-size:13px;padding:10px 18px;border-radius:8px;">Abrir soportes del negocio</a>
      </div>
    </div>
  </body>
</html>`;

      await transporter.sendMail({
        from: env.mailFrom(),
        to: advisor.email,
        subject: `⏳ Separación vence mañana: ${lotSummary} (${pendingStr})`,
        html,
        text: [
          `Hola ${advisor.displayName},`,
          '',
          `Mañana ${formatCivilDateEs(due.dueDate)} vence el pago de separación:`,
          `Lote: ${lotSummary}`,
          `Valor pendiente: ${valueSummary}`,
          `Cliente: ${clientName}`,
          `Teléfono: ${clientPhone}`,
          '',
          `Sube el comprobante en: ${dealUrl}`,
        ].join('\n'),
      });
      emailSent = true;
    } catch (mailErr) {
      logger.warn('[SeparationReminder] Correo falló (best-effort)', {
        companyId,
        dealId: deal.id,
        advisorId,
        error: mailErr instanceof Error ? mailErr.message : String(mailErr),
      });
    }
  }

  return { pushSent, whatsappSent, whatsappVia, emailSent };
}
