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
  const sharp = (await import("sharp")).default;
  const fs = await import("fs");
  const path = await import("path");
  let logoUri = "";
  try {
    const lp = path.resolve(process.cwd(), "client/public/app-icon-192.png");
    if (fs.existsSync(lp)) logoUri = `data:image/png;base64,${fs.readFileSync(lp).toString("base64")}`;
  } catch {}
  const o: any = arguments[0] || {};
  const list: any[] = Array.isArray(arguments[1]) ? arguments[1] : (o.items || []);
  const esc = (v: any) => String(v ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  const clean = (v: any) => String(v ?? "").replace(/\(([^()]+)\)\s*\(\1\)/g, "($1)").trim();
  const fmt = (n: any) => Number(n || 0).toLocaleString("en-US");
  const W = 720, tblY = 278, rowH = 46;
  const rowsH = Math.max(list.length, 1) * rowH;
  const hasDisc = Number(o.discount || 0) > 0;
  const botY = tblY + 46 + rowsH + 34;
  const H = botY + (hasDisc ? 225 : 195);
  const addr = [o.city, o.district, o.addressDetails || o.address].filter(Boolean).join(" — ") || "صنعاء";
  const dt = o.createdAt ? new Date(o.createdAt).toLocaleDateString("en-CA") : "";
  const rows = list.map((it: any, i: number) => {
    const y = tblY + 46 + i * rowH;
    const bg = i % 2 === 0 ? "#FFFFFF" : "#FBF9F4";
    const qty = Number(it.quantity || 1);
    const up = Number(it.unitPrice ?? it.price ?? 0);
    const lt = Number(it.lineTotal ?? it.total ?? qty * up);
    const nm = esc(clean(it.productName || it.name || "منتج")).slice(0, 42);
    return `<rect x="44" y="${y}" width="${W-88}" height="${rowH}" fill="${bg}" opacity="0.93"/>
      <line x1="44" y1="${y+rowH}" x2="${W-44}" y2="${y+rowH}" stroke="#E3DCCB" stroke-width="1"/>
      <text x="${W-68}" y="${y+29}" text-anchor="middle" font-family="Noto Sans Arabic, sans-serif" font-size="14" fill="#5A636C">${i+1}</text>
      <text x="${W-106}" y="${y+29}" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="14.5" font-weight="600" fill="#1D2621">${nm}</text>
      <text x="275" y="${y+29}" text-anchor="middle" font-family="Noto Sans Arabic, sans-serif" font-size="14" fill="#374151">${qty}</text>
      <text x="190" y="${y+29}" text-anchor="middle" font-family="Noto Sans Arabic, sans-serif" font-size="14" fill="#374151">${fmt(up)}</text>
      <text x="95" y="${y+29}" text-anchor="middle" font-family="Noto Sans Arabic, sans-serif" font-size="14" font-weight="700" fill="#13462F">${fmt(lt)}</text>`;
  }).join("");
  const cols = [W-92, 315, 235, 145].map(x => `<line x1="${x}" y1="${tblY}" x2="${x}" y2="${tblY+46+rowsH}" stroke="#E3DCCB" stroke-width="0.9"/>`).join("");
  const wm = logoUri ? `<image href="${logoUri}" x="${W/2-115}" y="${tblY+28}" width="230" height="230" opacity="0.055"/>` : "";
  const lg = logoUri ? `<image href="${logoUri}" x="28" y="42" width="88" height="88"/>` : "";
  const discRow = hasDisc ? `<rect x="44" y="${botY+72}" width="265" height="34" fill="#FFFFFF" stroke="#E3DCCB" stroke-width="0.9"/><text x="295" y="${botY+94}" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="13" fill="#B28B2E">الخصم</text><text x="58" y="${botY+94}" text-anchor="start" font-family="Noto Sans Arabic, sans-serif" font-size="13" font-weight="700" fill="#B28B2E">-${fmt(o.discount)} ر.ي</text>` : "";
  const totBarY = botY + (hasDisc ? 106 : 72);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#D8B454"/><stop offset="50%" stop-color="#E8CE82"/><stop offset="100%" stop-color="#C89E38"/></linearGradient>
    <linearGradient id="c" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#F7F1E2"/><stop offset="100%" stop-color="#EFE6CF"/></linearGradient>
    <linearGradient id="e" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#18573B"/><stop offset="100%" stop-color="#0F3926"/></linearGradient>
  </defs>
  <rect width="${W}" height="${H}" fill="#FFFFFF"/>
  <rect x="0" y="0" width="${W}" height="${H}" fill="none" stroke="#E6DEC8" stroke-width="2"/>
  <rect x="0" y="28" width="380" height="120" fill="url(#c)"/>
  <line x1="0" y1="28" x2="360" y2="28" stroke="url(#g)" stroke-width="2.5"/>
  <line x1="0" y1="148" x2="340" y2="148" stroke="url(#g)" stroke-width="2.5"/>
  <polygon points="355,0 ${W},0 ${W},148 310,148" fill="url(#e)"/>
  <line x1="355" y1="0" x2="310" y2="148" stroke="url(#g)" stroke-width="4"/>
  ${lg}
  <line x1="126" y1="54" x2="126" y2="122" stroke="#C8A246" stroke-width="1.4" opacity="0.8"/>
  <text x="142" y="84" text-anchor="start" font-family="Noto Sans Arabic, sans-serif" font-size="30" font-weight="800" fill="#13462F">أورجنال</text>
  <text x="143" y="106" text-anchor="start" font-family="Noto Sans Arabic, sans-serif" font-size="14" font-weight="700" fill="#9E7B23" letter-spacing="3.5">ORIGINAL</text>
  <text x="143" y="125" text-anchor="start" font-family="Noto Sans Arabic, sans-serif" font-size="10.5" fill="#5A636C">الأسرع • الأوثق • الأكثر تنوعاً</text>
  <text x="${W-44}" y="62" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="38" font-weight="800" fill="#FFFFFF">فاتورة</text>
  <line x1="${W-285}" y1="76" x2="${W-44}" y2="76" stroke="#D8B454" stroke-width="1.2" opacity="0.85"/>
  <text x="${W-44}" y="102" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="13" font-weight="600" fill="#E8CE82">رقم الفاتورة:</text>
  <text x="${W-145}" y="102" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="14.5" font-weight="700" fill="#FFFFFF">${esc(o.orderNumber || "")}</text>
  <text x="${W-44}" y="128" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="13" font-weight="600" fill="#E8CE82">التاريخ:</text>
  <text x="${W-145}" y="128" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="13.5" fill="#F3EFE4">${esc(dt)}</text>
  <text x="${W-48}" y="196" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="13.5" font-weight="700" fill="#B28B2E">فاتورة إلى:</text>
  <text x="${W-125}" y="196" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="15" font-weight="700" fill="#1D2621">${esc(o.recipientName || "عميل كريم")}</text>
  <line x1="378" y1="206" x2="${W-48}" y2="206" stroke="#C8A246" stroke-width="1" stroke-dasharray="3,2"/>
  <text x="335" y="196" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="13.5" font-weight="700" fill="#B28B2E">رقم الهاتف:</text>
  <text x="48" y="196" text-anchor="start" font-family="Noto Sans Arabic, sans-serif" font-size="14" font-weight="600" fill="#1D2621">${esc(o.phone || "")}</text>
  <line x1="48" y1="206" x2="335" y2="206" stroke="#C8A246" stroke-width="1" stroke-dasharray="3,2"/>
  <text x="${W-48}" y="236" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="13" font-weight="700" fill="#B28B2E">العنوان:</text>
  <text x="${W-108}" y="236" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="13.5" fill="#4A5560">${esc(addr).slice(0, 62)}</text>
  <line x1="48" y1="248" x2="${W-48}" y2="248" stroke="#EAE4D5" stroke-width="1"/>
  ${wm}
  <rect x="44" y="${tblY}" width="${W-88}" height="${46+rowsH}" fill="none" stroke="#DFD7C4" stroke-width="1"/>
  <rect x="44" y="${tblY}" width="${W-88}" height="46" fill="#13462F"/>
  <rect x="44" y="${tblY+43}" width="${W-88}" height="3" fill="url(#g)"/>
  <text x="${W-68}" y="${tblY+29}" text-anchor="middle" font-family="Noto Sans Arabic, sans-serif" font-size="13.5" font-weight="700" fill="#E8CE82">م</text>
  <text x="${(W-92+315)/2}" y="${tblY+29}" text-anchor="middle" font-family="Noto Sans Arabic, sans-serif" font-size="14" font-weight="700" fill="#FFFFFF">اسم الصنف</text>
  <text x="275" y="${tblY+29}" text-anchor="middle" font-family="Noto Sans Arabic, sans-serif" font-size="13.5" font-weight="700" fill="#FFFFFF">الكمية</text>
  <text x="190" y="${tblY+29}" text-anchor="middle" font-family="Noto Sans Arabic, sans-serif" font-size="13.5" font-weight="700" fill="#FFFFFF">سعر الوحدة</text>
  <text x="95" y="${tblY+29}" text-anchor="middle" font-family="Noto Sans Arabic, sans-serif" font-size="13.5" font-weight="700" fill="#FFFFFF">المجموع</text>
  ${rows}
  ${cols}
  <text x="${W-48}" y="${botY+18}" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="14.5" font-weight="800" fill="#13462F">القواعد والملاحظات</text>
  <line x1="${W-205}" y1="${botY+26}" x2="${W-48}" y2="${botY+26}" stroke="#D8B454" stroke-width="1.5"/>
  <text x="${W-48}" y="${botY+50}" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="12" fill="#4A5560">• الدفع نقداً عند الاستلام.</text>
  <text x="${W-48}" y="${botY+72}" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="12" fill="#4A5560">• يرجى مراجعة الطلب والتأكد منه عند التسليم.</text>
  <text x="${W-48}" y="${botY+94}" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="12" fill="#4A5560">• تُحفظ هذه الفاتورة كسجل رسمي لمتجر أورجنال.</text>
  <rect x="44" y="${botY}" width="265" height="36" fill="#F8F6F0" stroke="#E3DCCB" stroke-width="0.9"/>
  <text x="295" y="${botY+23}" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="13" font-weight="600" fill="#4A5560">المجموع الفرعي</text>
  <text x="58" y="${botY+23}" text-anchor="start" font-family="Noto Sans Arabic, sans-serif" font-size="13.5" font-weight="700" fill="#1D2621">${fmt(o.subtotal)} ر.ي</text>
  <rect x="44" y="${botY+36}" width="265" height="36" fill="#FFFFFF" stroke="#E3DCCB" stroke-width="0.9"/>
  <text x="295" y="${botY+59}" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="13" font-weight="600" fill="#4A5560">رسوم التوصيل</text>
  <text x="58" y="${botY+59}" text-anchor="start" font-family="Noto Sans Arabic, sans-serif" font-size="13.5" font-weight="700" fill="#1D2621">${fmt(o.deliveryFee)} ر.ي</text>
  ${discRow}
  <rect x="44" y="${totBarY}" width="265" height="44" fill="#13462F"/>
  <rect x="44" y="${totBarY}" width="265" height="3" fill="url(#g)"/>
  <text x="295" y="${totBarY+28}" text-anchor="end" font-family="Noto Sans Arabic, sans-serif" font-size="15" font-weight="800" fill="#E8CE82">المجموع الكلي</text>
  <text x="58" y="${totBarY+28}" text-anchor="start" font-family="Noto Sans Arabic, sans-serif" font-size="18" font-weight="800" fill="#FFFFFF">${fmt(o.total)} ر.ي</text>
  <line x1="48" y1="${H-56}" x2="${W/2-14}" y2="${H-56}" stroke="#E3DCCB" stroke-width="1"/>
  <polygon points="${W/2},${H-61} ${W/2+6},${H-56} ${W/2},${H-51} ${W/2-6},${H-56}" fill="#D8B454"/>
  <line x1="${W/2+14}" y1="${H-56}" x2="${W-48}" y2="${H-56}" stroke="#E3DCCB" stroke-width="1"/>
  <text x="${W/2}" y="${H-30}" text-anchor="middle" font-family="Noto Sans Arabic, sans-serif" font-size="14" font-weight="700" fill="#13462F">شكراً لاختياركم أورجنال</text>
  <text x="${W/2}" y="${H-12}" text-anchor="middle" font-family="Noto Sans Arabic, sans-serif" font-size="11" fill="#6B7280">صنعاء — شارع الرقاص، جوار بنك الكريمي</text>
</svg>`;
  return await sharp(Buffer.from(svg)).png().toBuffer();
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
