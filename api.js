const { Pool } = require("pg");
const crypto = require("crypto");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const WATER_PRICE = Number(process.env.WATER_PRICE || 18000);
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID || "6428983811";

function hashPassword(pwd) {
  return crypto.createHash("sha256").update(String(pwd)).digest("hex");
}

async function sendTelegramMessage(chatId, text, replyMarkup = null) {
  if (!BOT_TOKEN || !chatId) return;
  try {
    const body = { chat_id: chatId, text, parse_mode: "HTML" };
    if (replyMarkup) body.reply_markup = replyMarkup;
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    console.error("TG error:", e.message);
  }
}

function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    },
    body: JSON.stringify(payload),
  };
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return jsonResponse(200, { ok: true });
  }

  try {
    const path = (event.path || "").replace(/^.*\/api\/?/, "").replace(/^\/+/, "");
    const method = event.httpMethod;
    const data = event.body ? JSON.parse(event.body) : {};

    // 1. LOGIN (telefon + parol)
    if (path === "login" && method === "POST") {
      const phone = String(data.phone || "").trim();
      const password = String(data.password || "");
      const pwdHash = hashPassword(password);

      const res = await pool.query(
        `SELECT id, full_name, phone, telegram_id, role, total_orders, total_water_taken, returned_bottles, remaining_bottles
         FROM users WHERE phone = $1 AND password_hash = $2`,
        [phone, pwdHash]
      );

      if (res.rows.length === 0) {
        return jsonResponse(401, { error: "Telefon raqam yoki parol noto'g'ri!" });
      }
      return jsonResponse(200, { user: res.rows[0], waterPrice: WATER_PRICE });
    }

    // 2. RO'YXATDAN O'TISH (yangi mijoz yoki admin tomonidan haydovchi qo'shish)
    if (path === "register" && method === "POST") {
      const full_name = String(data.full_name || "").trim();
      const phone = String(data.phone || "").trim();
      const password = String(data.password || "123456");
      const role = data.role === "driver" ? "driver" : "customer";
      const telegram_id = data.telegram_id ? Number(data.telegram_id) : null;

      if (!full_name || !phone) {
        return jsonResponse(400, { error: "Ism va telefon raqam majburiy." });
      }

      const pwdHash = hashPassword(password);
      const exists = await pool.query("SELECT id FROM users WHERE phone = $1", [phone]);
      if (exists.rows.length > 0) {
        return jsonResponse(409, { error: "Bu telefon raqam allaqachon ro'yxatdan o'tgan." });
      }

      const ins = await pool.query(
        `INSERT INTO users (full_name, phone, telegram_id, password_hash, role)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, full_name, phone, telegram_id, role, total_orders, total_water_taken, returned_bottles, remaining_bottles`,
        [full_name, phone, telegram_id, pwdHash, role]
      );
      return jsonResponse(201, { user: ins.rows[0] });
    }

    // 3. DASHBOARD MA'LUMOTLARI (rolga qarab)
    if (path === "dashboard" && method === "GET") {
      const qs = event.queryStringParameters || {};
      const userId = Number(qs.userId);
      const role = qs.role;

      const userRes = userId
        ? await pool.query(
            `SELECT id, full_name, phone, telegram_id, role, total_orders, total_water_taken, returned_bottles, remaining_bottles
             FROM users WHERE id = $1`,
            [userId]
          )
        : { rows: [] };

      const ordersRes = await pool.query(
        `SELECT * FROM orders ORDER BY created_at DESC LIMIT 100`
      );

      // Bugungi kun tahlili (Toshkent vaqti +5)
      const statsRes = await pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE (created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Tashkent')::date = (NOW() AT TIME ZONE 'Asia/Tashkent')::date) AS today_orders_count,
          COALESCE(SUM(water_count) FILTER (WHERE status IN ('delivered', 'confirmed') AND (delivered_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Tashkent')::date = (NOW() AT TIME ZONE 'Asia/Tashkent')::date), 0) AS today_water_delivered,
          COALESCE(SUM(water_count) FILTER (WHERE (created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Tashkent')::date = (NOW() AT TIME ZONE 'Asia/Tashkent')::date), 0) AS today_water_ordered,
          COALESCE(SUM(returned_bottles_on_delivery) FILTER (WHERE status = 'confirmed' AND (confirmed_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Tashkent')::date = (NOW() AT TIME ZONE 'Asia/Tashkent')::date), 0) AS today_returned_bottles
        FROM orders
      `);

      const customersRes = await pool.query(`
        SELECT id, full_name, phone, telegram_id, total_orders, total_water_taken, returned_bottles, remaining_bottles
        FROM users WHERE role = 'customer' ORDER BY remaining_bottles DESC, id DESC
      `);

      const driversRes = await pool.query(`
        SELECT id, full_name, phone, telegram_id FROM users WHERE role = 'driver' ORDER BY id ASC
      `);

      const st = statsRes.rows[0] || {};
      const waterTaken = Number(st.today_water_delivered || 0);
      const returnedBottles = Number(st.today_returned_bottles || 0);

      return jsonResponse(200, {
        user: userRes.rows[0] || null,
        role,
        waterPrice: WATER_PRICE,
        orders: ordersRes.rows,
        customers: customersRes.rows,
        drivers: driversRes.rows,
        dailyAnalysis: {
          today_orders_count: Number(st.today_orders_count || 0),
          today_water_ordered: Number(st.today_water_ordered || 0),
          today_water_taken: waterTaken,
          today_returned_bottles: returnedBottles,
          today_unreturned_bottles: Math.max(0, waterTaken - returnedBottles),
          today_revenue: waterTaken * WATER_PRICE,
        },
      });
    }

    // 4. BUYURTMA YARATISH (Web orqali)
    if (path === "orders/create" && method === "POST") {
      const customerId = data.customer_id ? Number(data.customer_id) : null;
      const waterCount = Math.max(1, Number(data.water_count || 1));
      const lat = Number(data.lat);
      const lng = Number(data.lng);
      const addressText = String(data.address_text || "Xarita manzili").trim();

      if (Number.isNaN(lat) || Number.isNaN(lng)) {
        return jsonResponse(400, { error: "Xaritadan manzilni tanlang (lat/lng)." });
      }

      let customer = null;
      if (customerId) {
        const u = await pool.query("SELECT * FROM users WHERE id = $1", [customerId]);
        customer = u.rows[0] || null;
      }

      const ins = await pool.query(
        `INSERT INTO orders (customer_id, customer_telegram_id, customer_name, customer_phone, water_count, lat, lng, address_text, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'new')
         RETURNING *`,
        [
          customer ? customer.id : null,
          customer ? customer.telegram_id : null,
          customer ? customer.full_name : String(data.customer_name || "Web Mijoz"),
          customer ? customer.phone : String(data.customer_phone || ""),
          waterCount,
          lat,
          lng,
          addressText,
        ]
      );

      const order = ins.rows[0];
      const msg =
        `🆕 <b>Yangi suv buyurtmasi #${order.id}</b>\n` +
        `👤 Mijoz: <b>${order.customer_name}</b> (${order.customer_phone || "tel yo'q"})\n` +
        `💧 Suv soni: <b>${order.water_count} dona</b> (${(order.water_count * WATER_PRICE).toLocaleString()} so'm)\n` +
        `📍 Manzil: ${order.address_text}\n` +
        `🗺 Koordinata: <code>${order.lat.toFixed(5)}, ${order.lng.toFixed(5)}</code>`;

      await sendTelegramMessage(ADMIN_CHAT_ID, msg);
      const drivers = await pool.query("SELECT telegram_id FROM users WHERE role = 'driver' AND telegram_id IS NOT NULL");
      for (const d of drivers.rows) {
        await sendTelegramMessage(d.telegram_id, msg);
      }

      return jsonResponse(201, { order });
    }

    // 5. HAYDOVCHI MANZILNI BAND QILISHI
    if (path === "orders/claim" && method === "POST") {
      const orderId = Number(data.order_id);
      const driverId = Number(data.driver_id);
      const driverName = String(data.driver_name || "Haydovchi");

      const upd = await pool.query(
        `UPDATE orders
         SET status = 'assigned', driver_id = $2, driver_name = $3, assigned_at = NOW()
         WHERE id = $1 AND status = 'new'
         RETURNING *`,
        [orderId, driverId, driverName]
      );

      if (upd.rows.length === 0) {
        return jsonResponse(400, { error: "Bu buyurtma allaqachon band qilingan yoki topilmadi." });
      }

      const order = upd.rows[0];
      await sendTelegramMessage(
        ADMIN_CHAT_ID,
        `🚚 Buyurtma <b>#${order.id}</b> haydovchi <b>${driverName}</b> tomonidan band qilindi.`
      );
      if (order.customer_telegram_id) {
        await sendTelegramMessage(
          order.customer_telegram_id,
          `🚚 Sizning <b>#${order.id}</b>-sonli suv buyurtmangizni haydovchi <b>${driverName}</b> o'ziga oldi va yo'lga chiqmoqda!`
        );
      }

      return jsonResponse(200, { order: upd.rows[0] });
    }

    // 6. HAYDOVCHI YETKAZIB BERGANDAN KEYIN MIJOZ "YETKAZILDI" TUGMASINI BOSISHI
    if (path === "orders/confirm-delivered" && method === "POST") {
      const orderId = Number(data.order_id);
      const returnedBottles = Math.max(0, Number(data.returned_bottles || 0));

      const ordRes = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
      if (ordRes.rows.length === 0) {
        return jsonResponse(404, { error: "Buyurtma topilmadi." });
      }
      const order = ordRes.rows[0];
      if (order.status === "confirmed") {
        return jsonResponse(200, { order, alreadyConfirmed: true });
      }

      const safeReturned = Math.min(returnedBottles, order.water_count);

      const updOrder = await pool.query(
        `UPDATE orders
         SET status = 'confirmed',
             returned_bottles_on_delivery = $2,
             delivered_at = COALESCE(delivered_at, NOW()),
             confirmed_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [orderId, safeReturned]
      );

      // Mijozdagi buyurtmalar soni, olingan suv, qaytarilgan va qolgan idishlarni yangilash
      if (order.customer_id) {
        await pool.query(
          `UPDATE users
           SET total_orders = total_orders + 1,
               total_water_taken = total_water_taken + $2,
               returned_bottles = returned_bottles + $3,
               remaining_bottles = GREATEST(0, (total_water_taken + $2) - (returned_bottles + $3))
           WHERE id = $1`,
          [order.customer_id, order.water_count, safeReturned]
        );
      } else if (order.customer_telegram_id) {
        await pool.query(
          `UPDATE users
           SET total_orders = total_orders + 1,
               total_water_taken = total_water_taken + $2,
               returned_bottles = returned_bottles + $3,
               remaining_bottles = GREATEST(0, (total_water_taken + $2) - (returned_bottles + $3))
           WHERE telegram_id = $1`,
          [order.customer_telegram_id, order.water_count, safeReturned]
        );
      }

      const confirmedOrder = updOrder.rows[0];
      const notifyText =
        `✅ <b>Buyurtma #${confirmedOrder.id} tasdiqlandi!</b>\n` +
        `Mijoz <b>${confirmedOrder.customer_name || "Mijoz"}</b> <b>"Yetkazildi"</b> tugmasini bosdi.\n` +
        `💧 Olingan suv: <b>${confirmedOrder.water_count} dona</b>\n` +
        `♻️ Qaytarilgan idish: <b>${safeReturned} dona</b>\n` +
        `🚚 Haydovchi: <b>${confirmedOrder.driver_name || "Haydovchi"}</b>`;

      await sendTelegramMessage(ADMIN_CHAT_ID, notifyText);
      const drivers = await pool.query("SELECT telegram_id FROM users WHERE role = 'driver' AND telegram_id IS NOT NULL");
      for (const d of drivers.rows) {
        await sendTelegramMessage(d.telegram_id, notifyText);
      }

      return jsonResponse(200, { order: confirmedOrder });
    }

    return jsonResponse(404, { error: "Endpoint topilmadi." });
  } catch (err) {
    console.error("API error:", err);
    return jsonResponse(500, { error: err.message || "Server xatosi" });
  }
};