import type { Express } from "express";
import express from "express";
import sharp from "sharp";
import { and, desc, eq, gte } from "drizzle-orm";
import { getDb } from "./db";
import { orderEvents, orderItems, orders } from "../drizzle/schema";

const STATUS_LABELS: Record<string, string> = {
  new: "🆕 جديد",
  preparing: "🟡 قيد التجهيز",
  ready: "📦 جاهز للتوصيل",
  out_for_delivery: "🛵 خرج للتوصيل",
  delivered: "✅ تم التسليم",
  cancelled: "❌ ملغي",
};

const VALID_STATUSES = new Set(["new", "preparing", "ready", "out_for_delivery", "delivered", "cancelled"]);

function escHtml(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getBotConfig() {
  const token = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatIds = String(process.env.TELEGRAM_CHAT_ID || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  const driverChatId = String(process.env.TELEGRAM_DRIVER_CHAT_ID || "").trim();
  const webhookSecret = String(process.env.TELEGRAM_WEBHOOK_SECRET || "").trim();
  const baseUrl = String(process.env.PUBLIC_STORE_URL || "https://original-store-xmyf.onrender.com").replace(/\/+$/, "");
  return { token, chatIds, driverChatId, webhookSecret, baseUrl };
}

function normalizeWaPhone(raw: string): string {
  const digits = String(raw || "").replace(/\D+/g, "");
  if (digits.startsWith("967") && digits.length >= 12) return digits;
  if (digits.startsWith("0") && digits.length >= 9) return "967" + digits.slice(1);
  if (digits.length === 9) return "967" + digits;
  return digits;
}

async function tgCall(token: string, method: string, payload: Record<string, unknown>, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    return await res.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function tgSendPhoto(token: string, chatId: string, pngBuffer: Buffer, caption: string) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("caption", caption);
    form.append("parse_mode", "HTML");
    form.append("photo", new Blob([new Uint8Array(pngBuffer)], { type: "image/png" }), "invoice.png");
    await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
      method: "POST",
      body: form,
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function buildOrderKeyboard(order: any, baseUrl: string) {
  const id = order.id;
  const waPhone = normalizeWaPhone(order.phone || "");
  const waMsg = encodeURIComponent(`مرحباً ${order.recipientName || ""}، معك متجر أورجنال بخصوص طلبك رقم ${order.orderNumber}`);
  const waUrl = waPhone ? `https://wa.me/${waPhone}?text=${waMsg}` : baseUrl;
  const adminUrl = `${baseUrl}/admin/orders?order=${encodeURIComponent(order.orderNumber)}`;

  return {
    inline_keyboard: [
      [
        { text: "🟡 تجهيز", callback_data: `st:${id}:preparing` },
        { text: "📦 جاهز", callback_data: `st:${id}:ready` },
        { text: "🛵 بالتوصيل", callback_data: `st:${id}:out_for_delivery` },
      ],
      [
        { text: "✅ تم التسليم", callback_data: `st:${id}:delivered` },
        { text: "❌ إلغاء", callback_data: `st:${id}:cancelled` },
      ],
      [
        { text: "🧾 صورة الفاتورة", callback_data: `inv:${id}` },
        { text: "📤 بطاقة المندوب", callback_data: `drv:${id}` },
      ],
      [
        { text: "💬 واتساب الزبون", url: waUrl },
        { text: "🔗 فتح باللوحة", url: adminUrl },
      ],
    ],
  };
}

function buildConfirmKeyboard(orderId: number, nextStatus: string) {
  const label = STATUS_LABELS[nextStatus] || nextStatus;
  return {
    inline_keyboard: [
      [
        { text: `✅ تأكيد: ${label}`, callback_data: `cf:${orderId}:${nextStatus}` },
      ],
      [
        { text: "↩️ تراجع", callback_data: `bk:${orderId}` },
      ],
    ],
  };
}

function formatOrderText(order: any, items: any[]): string {
  const stLabel = STATUS_LABELS[order.status] || order.status;
  const waDigits = normalizeWaPhone(order.phone || "");
  const telDisplay = waDigits ? `+${waDigits}` : escHtml(order.phone || "");
  const dt = order.createdAt
    ? new Date(order.createdAt).toLocaleString("ar-YE", { timeZone: "Asia/Aden", dateStyle: "short", timeStyle: "short" })
    : "";

  const itemLines = items.length
    ? items.map((it, idx) => {
        const lineTotal = Number(it.lineTotal ?? Number(it.unitPrice || 0) * Number(it.quantity || 1));
        return `${idx + 1}. <b>${escHtml(it.productName)}</b>\n   ${Number(it.quantity || 1)} × ${Number(it.unitPrice || 0).toLocaleString("en-US")} = <b>${lineTotal.toLocaleString("en-US")} ر.ي</b>`;
      }).join("\n")
    : "لا توجد أصناف مسجلة";

  const lines = [
    `<b>🛍️ طلب أورجنال — ${escHtml(order.orderNumber)}</b>`,
    `📌 الحالة: <b>${stLabel}</b>`,
    dt ? `🕒 الوقت: ${escHtml(dt)}` : "",
    "",
    `👤 العميل: <b>${escHtml(order.recipientName)}</b>`,
    `📞 الاتصال: ${telDisplay}`,
    `📍 العنوان: ${escHtml(order.city)} — ${escHtml(order.district)}`,
    order.addressDetails ? `🏷️ أقرب معلم: ${escHtml(order.addressDetails)}` : "",
    order.customerNote ? `📝 ملاحظة: ${escHtml(order.customerNote)}` : "",
    "",
    `<b>📦 الأصناف (${items.length}):</b>`,
    itemLines,
    "",
    `▫️ قيمة المنتجات: ${Number(order.subtotal || 0).toLocaleString("en-US")} ر.ي`,
    `▫️ رسوم التوصيل: ${Number(order.deliveryFee || 0) === 0 ? "مجاني" : Number(order.deliveryFee || 0).toLocaleString("en-US") + " ر.ي"}`,
    Number(order.discount || 0) > 0 ? `▫️ الخصم: -${Number(order.discount).toLocaleString("en-US")} ر.ي` : "",
    `💰 <b>الإجمالي النهائي: ${Number(order.total || 0).toLocaleString("en-US")} ر.ي</b>`,
  ];
  return lines.filter((x) => x !== "").join("\n");
}

function formatDriverCard(order: any, items: any[]): string {
  const waDigits = normalizeWaPhone(order.phone || "");
  const telDisplay = waDigits ? `+${waDigits}` : escHtml(order.phone || "");
  return [
    `<b>🛵 بطاقة توصيل — ${escHtml(order.orderNumber)}</b>`,
    `👤 العميل: <b>${escHtml(order.recipientName)}</b>`,
    `📞 اتصال: ${telDisplay}`,
    `📍 الموقع: ${escHtml(order.city)} — ${escHtml(order.district)}`,
    order.addressDetails ? `🏷️ المعلم: ${escHtml(order.addressDetails)}` : "",
    order.customerNote ? `📝 ملاحظة العميل: ${escHtml(order.customerNote)}` : "",
    `📦 عدد الأصناف: ${items.length}`,
    `💵 <b>المبلغ المطلوب تحصيله: ${Number(order.total || 0).toLocaleString("en-US")} ر.ي</b>`,
  ].filter(Boolean).join("\n");
}

async function renderInvoicePng(order: any, items: any[]): Promise<Buffer> {
  const cleanStatus: Record<string, string> = {
    new: "جديد",
    preparing: "قيد التجهيز",
    ready: "جاهز للتوصيل",
    out_for_delivery: "خرج للتوصيل",
    delivered: "تم التسليم",
    cancelled: "ملغي",
  };
  const dedupeLabel = (s: string) => s.replace(/\(([^()]+)\)\s*\(\1\)/g, "($1)").trim();
  const fmtMoney = (n: number) => `${Number(n || 0).toLocaleString("en-US")} ر.ي`;

  const W = 600;
  const shown = items.slice(0, 24);
  const rowH = 56;
  const headerH = 148;
  const metaH = 178;
  const listHeadH = 38;
  const listH = Math.max(1, shown.length) * rowH;
  const hasDiscount = Number(order.discount || 0) > 0;
  const totalsH = hasDiscount ? 196 : 162;
  const footerH = 68;
  const H = headerH + metaH + listHeadH + listH + totalsH + footerH + 40;

  const dt = order.createdAt
    ? new Date(order.createdAt).toLocaleString("ar-YE", { timeZone: "Asia/Aden", dateStyle: "short", timeStyle: "short" })
    : "";
  const stText = escHtml(cleanStatus[order.status] || String(order.status || ""));
  const phone = `+${normalizeWaPhone(order.phone || "")}`;

  const rows = shown.map((it, idx) => {
    const y = headerH + metaH + listHeadH + idx * rowH + 20;
    const rawName = dedupeLabel(String(it.productName || ""));
    const name = escHtml(rawName.length > 34 ? rawName.slice(0, 33) + "…" : rawName);
    const qty = Number(it.quantity || 1);
    const unitP = Number(it.unitPrice || 0).toLocaleString("en-US");
    const lineT = Number(it.lineTotal ?? qty * Number(it.unitPrice || 0));
    const sep = idx < shown.length - 1
      ? `<line x1="44" y1="${y + rowH}" x2="${W - 44}" y2="${y + rowH}" stroke="#eef3ef" stroke-width="1"/>`
      : "";
    return `
      <text x="${W - 44}" y="${y + 25}" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="16" font-weight="700" fill="#143a28" text-anchor="end">${name}</text>
      <text x="${W - 44}" y="${y + 45}" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="13" fill="#64748b" text-anchor="end">${qty} حبة × ${unitP}</text>
      <text x="44" y="${y + 34}" direction="ltr" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="16" font-weight="700" fill="#13462f" text-anchor="start"><tspan font-weight="800">${lineT.toLocaleString("en-US")}</tspan><tspan dx="4" font-size="13" fill="#64748b">ر.ي</tspan></text>
      ${sep}
    `;
  }).join("\n");

  const tTop = headerH + metaH + listHeadH + listH + 28;
  const totalBoxY = tTop + (hasDiscount ? 104 : 72);
  const discRow = hasDiscount
    ? `<text x="${W - 44}" y="${tTop + 86}" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="15" fill="#dc2626" text-anchor="end">الخصم</text>
       <text x="44" y="${tTop + 86}" direction="ltr" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="15" font-weight="700" fill="#dc2626" text-anchor="start">-${Number(order.discount).toLocaleString("en-US")} ر.ي</text>`
    : "";

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
  <svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
    <rect width="${W}" height="${H}" fill="#f5f3ec"/>
    <rect x="20" y="20" width="${W - 40}" height="${H - 40}" rx="24" fill="#ffffff" stroke="#e2ddd0" stroke-width="1.5"/>

    <!-- Header -->
    <rect x="20" y="20" width="${W - 40}" height="${headerH}" rx="24" fill="#13462f"/>
    <rect x="20" y="${headerH - 4}" width="${W - 40}" height="24" fill="#13462f"/>
    <rect x="20" y="${headerH + 16}" width="${W - 40}" height="5" fill="#d8b454"/>

    <text x="${W / 2}" y="72" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="30" font-weight="800" fill="#d8b454" text-anchor="middle">ORIGINAL</text>
    <text x="${W / 2}" y="106" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="22" font-weight="700" fill="#ffffff" text-anchor="middle">أورجنال</text>
    <text x="${W / 2}" y="138" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="13" fill="#cde0d4" text-anchor="middle">صنعاء — شارع الرقاص، جوار بنك الكريمي</text>

    <!-- Order Meta -->
    <text x="${W - 44}" y="${headerH + 56}" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="13" fill="#64748b" text-anchor="end">رقم الفاتورة</text>
    <text x="${W - 44}" y="${headerH + 84}" direction="ltr" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="22" font-weight="800" fill="#13462f" text-anchor="end">${escHtml(order.orderNumber)}</text>

    <rect x="44" y="${headerH + 46}" width="118" height="32" rx="16" fill="#eef5f0" stroke="#cde0d4" stroke-width="1"/>
    <text x="103" y="${headerH + 68}" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="13" font-weight="700" fill="#13462f" text-anchor="middle">${stText}</text>
    <text x="44" y="${headerH + 98}" direction="ltr" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="12" fill="#64748b" text-anchor="start">${escHtml(dt)}</text>

    <line x1="44" y1="${headerH + 114}" x2="${W - 44}" y2="${headerH + 114}" stroke="#e8ede9" stroke-width="1.5" stroke-dasharray="6,5"/>

    <text x="${W - 44}" y="${headerH + 144}" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="15" font-weight="700" fill="#143a28" text-anchor="end">${escHtml(order.recipientName || "")}</text>
    <text x="44" y="${headerH + 144}" direction="ltr" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="14" font-weight="700" fill="#13462f" text-anchor="start">${escHtml(phone)}</text>
    <text x="${W - 44}" y="${headerH + 170}" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="13" fill="#475569" text-anchor="end">${escHtml(order.city || "")} — ${escHtml(order.district || "")}${order.addressDetails ? " · " + escHtml(order.addressDetails) : ""}</text>

    <!-- Items Header -->
    <rect x="36" y="${headerH + metaH + 8}" width="${W - 72}" height="32" rx="10" fill="#f4f8f5"/>
    <text x="${W - 48}" y="${headerH + metaH + 30}" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="13" font-weight="700" fill="#13462f" text-anchor="end">الأصناف المطلوبة (${items.length})</text>
    <text x="48" y="${headerH + metaH + 30}" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="13" font-weight="700" fill="#13462f" text-anchor="start">المبلغ</text>

    ${rows}

    <!-- Totals -->
    <line x1="44" y1="${tTop}" x2="${W - 44}" y2="${tTop}" stroke="#e8ede9" stroke-width="1.5" stroke-dasharray="6,5"/>

    <text x="${W - 44}" y="${tTop + 28}" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="14" fill="#475569" text-anchor="end">قيمة المنتجات</text>
    <text x="44" y="${tTop + 28}" direction="ltr" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="15" font-weight="700" fill="#1e293b" text-anchor="start">${Number(order.subtotal || 0).toLocaleString("en-US")} ر.ي</text>

    <text x="${W - 44}" y="${tTop + 56}" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="14" fill="#475569" text-anchor="end">رسوم التوصيل</text>
    <text x="44" y="${tTop + 56}" direction="ltr" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="15" font-weight="700" fill="#1e293b" text-anchor="start">${Number(order.deliveryFee || 0) === 0 ? "مجاني" : Number(order.deliveryFee || 0).toLocaleString("en-US") + " ر.ي"}</text>

    ${discRow}

    <rect x="36" y="${totalBoxY}" width="${W - 72}" height="58" rx="14" fill="#13462f"/>
    <text x="${W - 56}" y="${totalBoxY + 36}" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="17" font-weight="700" fill="#e5f2ea" text-anchor="end">الإجمالي النهائي</text>
    <text x="56" y="${totalBoxY + 38}" direction="ltr" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="22" font-weight="800" fill="#d8b454" text-anchor="start"><tspan>${Number(order.total || 0).toLocaleString("en-US")}</tspan><tspan dx="5" font-size="15" fill="#e5f2ea">ر.ي</tspan></text>

    <!-- Footer -->
    <text x="${W / 2}" y="${H - 46}" font-family="Noto Sans Arabic, DejaVu Sans, sans-serif" font-size="13" font-weight="700" fill="#13462f" text-anchor="middle">شكراً لتسوقك من متجر أورجنال</text>
  </svg>`;

  return await sharp(Buffer.from(svg)).png({ quality: 94 }).toBuffer();
}

export async function sendRichOrderToTelegram(orderId: number): Promise<boolean> {
  const { token, chatIds, baseUrl } = getBotConfig();
  if (!token || !chatIds.length) return false;

  const db = await getDb();
  if (!db) return false;

  const order = (await db.select().from(orders).where(eq(orders.id, orderId)).limit(1))[0];
  if (!order) return false;
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));

  const text = formatOrderText(order, items);
  const reply_markup = buildOrderKeyboard(order, baseUrl);

  await Promise.allSettled(
    chatIds.map((chat_id) =>
      tgCall(token, "sendMessage", {
        chat_id,
        text,
        parse_mode: "HTML",
        reply_markup,
        disable_web_page_preview: true,
      })
    )
  );
  return true;
}

export function registerTelegramBotRoutes(app: Express, requireAdminHttp: any) {
  app.post("/api/telegram/webhook", express.json(), async (req: any, res: any) => {
    const { token, chatIds, driverChatId, webhookSecret, baseUrl } = getBotConfig();
    if (!token) return res.status(200).json({ ok: true });

    if (webhookSecret) {
      const provided = String(req.headers["x-telegram-bot-api-secret-token"] || "");
      if (provided !== webhookSecret) {
        return res.status(403).json({ ok: false });
      }
    }

    const update = req.body || {};
    const db = await getDb();
    if (!db) return res.status(200).json({ ok: true });

    // --- Handle inline button callbacks ---
    if (update.callback_query) {
      const cb = update.callback_query;
      const chatId = String(cb.message?.chat?.id || "");
      const msgId = cb.message?.message_id;
      const data = String(cb.data || "");

      if (!chatIds.includes(chatId)) {
        await tgCall(token, "answerCallbackQuery", { callback_query_id: cb.id, text: "غير مصرح لك بالتحكم.", show_alert: true });
        return res.status(200).json({ ok: true });
      }

      const parts = data.split(":");
      const action = parts[0];
      const orderId = Number(parts[1] || 0);
      if (!orderId) {
        await tgCall(token, "answerCallbackQuery", { callback_query_id: cb.id });
        return res.status(200).json({ ok: true });
      }

      const order = (await db.select().from(orders).where(eq(orders.id, orderId)).limit(1))[0];
      if (!order) {
        await tgCall(token, "answerCallbackQuery", { callback_query_id: cb.id, text: "الطلب غير موجود.", show_alert: true });
        return res.status(200).json({ ok: true });
      }

      // Step 1: Ask mandatory confirmation before changing status
      if (action === "st") {
        const nextStatus = parts[2] || "";
        if (!VALID_STATUSES.has(nextStatus)) {
          await tgCall(token, "answerCallbackQuery", { callback_query_id: cb.id });
          return res.status(200).json({ ok: true });
        }
        await tgCall(token, "answerCallbackQuery", { callback_query_id: cb.id, text: "يرجى تأكيد تغيير الحالة" });
        await tgCall(token, "editMessageReplyMarkup", {
          chat_id: chatId,
          message_id: msgId,
          reply_markup: buildConfirmKeyboard(orderId, nextStatus),
        });
        return res.status(200).json({ ok: true });
      }

      // Cancel confirmation → restore full order keyboard
      if (action === "bk") {
        await tgCall(token, "answerCallbackQuery", { callback_query_id: cb.id, text: "تم التراجع" });
        await tgCall(token, "editMessageReplyMarkup", {
          chat_id: chatId,
          message_id: msgId,
          reply_markup: buildOrderKeyboard(order, baseUrl),
        });
        return res.status(200).json({ ok: true });
      }

      // Step 2: Confirmed status update
      if (action === "cf") {
        const nextStatus = parts[2] || "";
        if (!VALID_STATUSES.has(nextStatus)) {
          await tgCall(token, "answerCallbackQuery", { callback_query_id: cb.id });
          return res.status(200).json({ ok: true });
        }
        await db.update(orders).set({ status: nextStatus as any }).where(eq(orders.id, orderId));
        await db.insert(orderEvents).values({
          orderId,
          status: nextStatus as any,
          note: `تم تحديث الحالة عبر بوت تليجرام إلى: ${STATUS_LABELS[nextStatus] || nextStatus}`,
          changedByUserId: null,
        });
        const updatedOrder = { ...order, status: nextStatus };
        const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
        await tgCall(token, "answerCallbackQuery", {
          callback_query_id: cb.id,
          text: `✅ تم التحويل إلى: ${STATUS_LABELS[nextStatus] || nextStatus}`,
          show_alert: false,
        });
        await tgCall(token, "editMessageText", {
          chat_id: chatId,
          message_id: msgId,
          text: formatOrderText(updatedOrder, items),
          parse_mode: "HTML",
          reply_markup: buildOrderKeyboard(updatedOrder, baseUrl),
          disable_web_page_preview: true,
        });
        return res.status(200).json({ ok: true });
      }

      // Generate and send invoice image (PNG)
      if (action === "inv") {
        await tgCall(token, "answerCallbackQuery", { callback_query_id: cb.id, text: "جاري تجهيز صورة الفاتورة..." });
        const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
        try {
          const png = await renderInvoicePng(order, items);
          await tgSendPhoto(
            token,
            chatId,
            png,
            `🧾 فاتورة الطلب <b>${escHtml(order.orderNumber)}</b> — الإجمالي: <b>${Number(order.total || 0).toLocaleString("en-US")} ر.ي</b>`
          );
        } catch {
          await tgCall(token, "sendMessage", {
            chat_id: chatId,
            text: formatOrderText(order, items),
            parse_mode: "HTML",
          });
        }
        return res.status(200).json({ ok: true });
      }

      // Send ready-to-forward driver card
      if (action === "drv") {
        await tgCall(token, "answerCallbackQuery", { callback_query_id: cb.id, text: "تم تجهيز بطاقة المندوب" });
        const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
        const waPhone = normalizeWaPhone(order.phone || "");
        const waMsg = encodeURIComponent(`مرحباً ${order.recipientName || ""}، أنا مندوب متجر أورجنال لتوصيل طلبك رقم ${order.orderNumber}`);
        const cardText = formatDriverCard(order, items);
        const targetChat = driverChatId || chatId;
        await tgCall(token, "sendMessage", {
          chat_id: targetChat,
          text: cardText,
          parse_mode: "HTML",
          reply_markup: waPhone
            ? { inline_keyboard: [[{ text: "💬 واتساب العميل", url: `https://wa.me/${waPhone}?text=${waMsg}` }]] }
            : undefined,
        });
        if (driverChatId && driverChatId !== chatId) {
          await tgCall(token, "sendMessage", { chat_id: chatId, text: `✅ تم إرسال بطاقة الطلب ${order.orderNumber} للمندوب.` });
        }
        return res.status(200).json({ ok: true });
      }

      return res.status(200).json({ ok: true });
    }

    // --- Handle admin text commands ---
    if (update.message && update.message.text) {
      const chatId = String(update.message.chat?.id || "");
      if (!chatIds.includes(chatId)) return res.status(200).json({ ok: true });

      const text = String(update.message.text || "").trim();
      if (text === "/start") {
        await tgCall(token, "sendMessage", {
          chat_id: chatId,
          text: [
            "<b>✅ أهلاً بك في بوت تحكم أورجنال</b>",
            "",
            "الأوامر المتاحة:",
            "• /today — ملخص طلبات ومبيعات اليوم",
            "• /order OR-010001 — عرض بطاقة أي طلب مع الأزرار والفاتورة",
            "",
            "أي طلب جديد سيصلك هنا تلقائياً مع أزرار تغيير الحالة (بتأكيد)، صورة الفاتورة، بطاقة المندوب، وواتساب الزبون.",
          ].join("\n"),
          parse_mode: "HTML",
        });
      } else if (text === "/today") {
        const start = new Date();
        start.setHours(0, 0, 0, 0);
        const todayOrders = await db.select().from(orders).where(gte(orders.createdAt, start)).orderBy(desc(orders.createdAt));
        const realOrders = todayOrders.filter((o: any) => !String(o.orderNumber || "").startsWith("REQ-") && o.status !== "cancelled");
        const sales = realOrders.reduce((s: number, o: any) => s + Number(o.total || 0), 0);
        const pending = realOrders.filter((o: any) => o.status === "new" || o.status === "preparing").length;
        await tgCall(token, "sendMessage", {
          chat_id: chatId,
          text: [
            "<b>📊 ملخص اليوم — أورجنال</b>",
            `🛍️ إجمالي الطلبات: <b>${realOrders.length}</b>`,
            `⏳ طلبات قيد الانتظار/التجهيز: <b>${pending}</b>`,
            `💰 إجمالي المبيعات: <b>${sales.toLocaleString("en-US")} ر.ي</b>`,
          ].join("\n"),
          parse_mode: "HTML",
        });
      } else if (text.startsWith("/order ")) {
        const targetNo = text.replace(/^\/order\s+/i, "").trim().replace(/^#/, "");
        const ord = (await db.select().from(orders).where(eq(orders.orderNumber, targetNo)).limit(1))[0];
        if (!ord) {
          await tgCall(token, "sendMessage", { chat_id: chatId, text: `لم يُعثر على الطلب: ${targetNo}` });
        } else {
          const items = await db.select().from(orderItems).where(eq(orderItems.orderId, ord.id));
          await tgCall(token, "sendMessage", {
            chat_id: chatId,
            text: formatOrderText(ord, items),
            parse_mode: "HTML",
            reply_markup: buildOrderKeyboard(ord, baseUrl),
            disable_web_page_preview: true,
          });
        }
      }
    }

    return res.status(200).json({ ok: true });
  });

  // Admin-only one-time webhook registration endpoint
  app.get("/api/telegram/setup-webhook", requireAdminHttp, async (_req: any, res: any) => {
    const { token, webhookSecret, baseUrl } = getBotConfig();
    if (!token) return res.status(400).json({ ok: false, error: "TELEGRAM_BOT_TOKEN غير مضبوط." });
    const webhookUrl = `${baseUrl}/api/telegram/webhook`;
    const result = await tgCall(token, "setWebhook", {
      url: webhookUrl,
      ...(webhookSecret ? { secret_token: webhookSecret } : {}),
    });
    return res.json({ ok: true, webhookUrl, telegram: result });
  });
}
